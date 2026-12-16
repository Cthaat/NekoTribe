/**
 * WebRTC 音视频通话状态机与信令控制器（app/composables/useWebRtcCalls.ts）
 * 职责：按 NuxtApp 实例维度维护单路实时音视频通话生命周期，涵盖安全上下文与媒体能力检测、
 * ICE 服务器获取、本地音视频采集、经 `useRealtimeSocket` 的全双工信令交换（邀请/接听/拒接/取消/挂断/SDP/批量 ICE）、
 * 响铃与通话时长超时控制、多端登录 `client_id` 隔离，以及按序串行化的入站信令帧处理。
 */
import { readonly, ref, shallowRef, watch } from 'vue';
import { useNuxtApp } from '#app';
import { v2GetUserById } from '@/api/v2/users';
import { v2GetCallIceServers, type CallMode } from '@/api/v2/webrtc';
import { usePreferenceStore } from '@/stores/user';
import { useRealtimeSocket, type RealtimeMessage } from './useRealtimeSocket';
import policy from '../../specifications/requirements/webrtc-calls.json';

/** 通话终止或建立失败的标准化原因码，供通话弹窗展示对应提示 */
type Problem = 'insecure' | 'unsupported' | 'unavailable' | 'permission' | 'devices' | 'busy' | 'timeout' | 'failed' | 'declined';
/** 当前进行中通话的核心状态快照 */
interface ActiveCall {
  id: string;
  conversationId: number;
  peerId: number;
  name: string;
  mode: CallMode;
  role: 'caller' | 'callee';
  phase: 'preparing' | 'incoming' | 'outgoing' | 'connecting' | 'active';
}
/** 通过实时 WebSocket 传输的序列化 ICE 候选结构 */
type WireCandidate = {candidate: string; sdp_mid?: string; sdp_mline_index?: number};

/** 检测当前浏览器环境是否满足安全上下文（HTTPS/localhost）及 WebRTC 媒体接口要求 */
function rtcSupport(): Problem | null {
  if (!globalThis.isSecureContext) return 'insecure';
  return typeof RTCPeerConnection === 'undefined' || !navigator.mediaDevices?.getUserMedia ? 'unsupported' : null;
}

/** 生成用于 call_id 与设备 client_id 的 UUID v4 字符串（兼容无 randomUUID 环境） */
function randomId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2,'0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

/** 为单个 NuxtApp 实例创建 WebRTC 通话状态仓库与信令编排器 */
function createCalls(app: ReturnType<typeof useNuxtApp>) {
  const realtime = useRealtimeSocket();
  const preferences = usePreferenceStore();
  const call = shallowRef<ActiveCall | null>(null);
  const localStream = shallowRef<MediaStream | null>(null);
  const remoteStream = shallowRef<MediaStream | null>(null);
  const problem = ref<Problem | null>(null);
  let clientId: string | undefined;
  let connection: RTCPeerConnection | null = null;
  let iceServers: RTCIceServer[] = [];
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let sendIceTimer: ReturnType<typeof setTimeout> | undefined;
  let remoteCandidates: RTCIceCandidateInit[] = [];
  let sendCandidates: WireCandidate[] = [];
  let unsubscribe: (() => void) | undefined;
  let stopOwnerWatch: (() => void) | undefined;
  let stopConnectionWatch: (() => void) | undefined;
  // frameChain 将异步入站信令串行排队，避免 SDP offer/answer 与 ICE 候选并发乱序竞争
  let frameChain = Promise.resolve();
  const localAccount = () => preferences.preferences.user.id;
  // 按当前登录生命周期惰性生成单端标识，用于多端同时在线时识别实际主叫/接听终端
  const device = () => clientId ??= randomId();

  /** 通过实时通道发送附带 call_id、conversation_id 与本端 client_id 的通话信令帧 */
  function signal(type: string, current: ActiveCall, extra: Record<string, unknown> = {}) {
    return realtime.send({type,data:{call_id:current.id,conversation_id:current.conversationId,client_id:device(),...extra}});
  }

  /** 彻底清理定时器、RTCPeerConnection、本地采集轨道及待发/待收 ICE 队列，并记录终止原因 */
  function clear(nextProblem: Problem | null = null) {
    clearTimeout(expiry);
    clearTimeout(sendIceTimer);
    expiry = sendIceTimer = undefined;
    call.value = null;
    const pc = connection;
    connection = null;
    pc?.close();
    for (const track of localStream.value?.getTracks() ?? []) track.stop();
    localStream.value = remoteStream.value = null;
    sendCandidates = [];
    remoteCandidates = [];
    iceServers = [];
    problem.value = nextProblem;
  }

  /** 主动结束当前通话：按阶段与角色向对端补发 hangup / reject / cancel 信令后再清理本地资源 */
  function end(nextProblem: Problem | null = null) {
    const current = call.value;
    if (!current) { clear(nextProblem); return; }
    if (current.phase === 'connecting' || current.phase === 'active') signal('call_hangup',current);
    else if (current.role === 'callee') signal('call_reject',current);
    else if (current.phase === 'outgoing') signal('call_cancel',current);
    clear(nextProblem);
  }

  /** 为指定通话 ID 设置单次超时闹钟（响铃超时或最大通话时长），触发后自动挂断 */
  function timeout(id: string, duration: number) {
    clearTimeout(expiry);
    expiry = setTimeout(() => { if (call.value?.id === id) end('timeout'); }, duration);
  }

  /** 通话前置准备：依次校验浏览器支持、拉取 ICE 服务器并申请麦克风/摄像头媒体流；中途通话取消则立即释放轨道 */
  async function prepare(current: ActiveCall): Promise<boolean> {
    const support = rtcSupport();
    if (support) { end(support); return false; }
    let configuration: RTCIceServer[];
    try { configuration = await app.runWithContext(v2GetCallIceServers); }
    catch { if (call.value?.id === current.id) end('unavailable'); return false; }
    if (call.value?.id !== current.id) return false;
    iceServers = configuration;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio:true,video:current.mode === 'video'});
      if (call.value?.id !== current.id) {
        stream.getTracks().forEach(track => track.stop());
        return false;
      }
      localStream.value = stream;
      return true;
    } catch (error) {
      if (call.value?.id === current.id) end(error instanceof DOMException && error.name === 'NotAllowedError' ? 'permission' : 'devices');
      return false;
    }
  }

  /** 作为主叫发起语音/视频通话：完成媒体准备后发送 call_invite 并进入 outgoing 响铃等待态 */
  async function start(conversationId: number, peerId: number, name: string, mode: CallMode) {
    if (call.value) { problem.value = 'busy'; return; }
    const support = rtcSupport();
    if (support) { problem.value = support; return; }
    if (!realtime.serverReady.value || !localAccount()) { problem.value = 'unavailable'; return; }
    const current: ActiveCall = {id:randomId(),conversationId,peerId,name,mode,role:'caller',phase:'preparing'};
    call.value = current;
    problem.value = null;
    if (!await prepare(current) || call.value?.id !== current.id) return;
    if (!signal('call_invite',current,{mode})) { clear('unavailable'); return; }
    call.value = {...current,phase:'outgoing'};
    timeout(current.id,policy.ring_ms);
  }

  /** 作为被叫接听来电：完成媒体准备后发送 call_accept 并切入 connecting 等待对端 SDP Offer */
  async function accept() {
    const current = call.value;
    if (!current || current.phase !== 'incoming') return;
    call.value = {...current,phase:'preparing'};
    if (!await prepare(current) || call.value?.id !== current.id) return;
    if (!signal('call_accept',current)) { end('unavailable'); return; }
    call.value = {...call.value,phase:'connecting'};
    timeout(current.id,policy.ring_ms);
  }

  /** 批量缓冲本地生成的 ICE 候选（75ms 合并窗口、单包上限 policy.max_ice_candidates）以降低信令包数量 */
  function queueLocalIce(current: ActiveCall, ice: RTCIceCandidate) {
    sendCandidates.push({candidate:ice.candidate,...(ice.sdpMid !== null ? {sdp_mid:ice.sdpMid} : {}),
      ...(ice.sdpMLineIndex !== null ? {sdp_mline_index:ice.sdpMLineIndex} : {})});
    if (sendIceTimer) return;
    sendIceTimer = setTimeout(() => {
      sendIceTimer = undefined;
      if (call.value?.id !== current.id) return;
      while (sendCandidates.length) {
        const candidates = sendCandidates.splice(0,policy.max_ice_candidates);
        if (!signal('call_ice',current,{candidates})) { end('unavailable'); break; }
      }
    }, 75);
  }

  /** 建立 RTCPeerConnection、挂载本地轨道与远端流/ICE/连接状态监听；主叫方同时创建并发送 SDP Offer */
  async function openPeer(current: ActiveCall) {
    const stream = localStream.value;
    if (!stream || connection) return;
    const pc = new RTCPeerConnection({iceServers});
    connection = pc;
    call.value = {...current,phase:'connecting'};
    timeout(current.id,policy.ring_ms);
    for (const track of stream.getTracks()) pc.addTrack(track,stream);
    pc.ontrack = event => {
      if (connection !== pc) return;
      remoteStream.value = event.streams[0] ?? new MediaStream([event.track]);
    };
    pc.onicecandidate = ({candidate}) => {
      if (candidate?.candidate && connection === pc) queueLocalIce(current,candidate);
    };
    pc.onconnectionstatechange = () => {
      if (connection !== pc || call.value?.id !== current.id) return;
      if (pc.connectionState === 'connected') {
        call.value = {...call.value,phase:'active'};
        timeout(current.id,policy.active_ms);
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') end('failed');
    };
    if (current.role === 'caller') {
      await pc.setLocalDescription(await pc.createOffer());
      if (connection === pc && pc.localDescription?.sdp && !signal('call_sdp_offer',current,{sdp:pc.localDescription.sdp})) end('unavailable');
    }
  }

  /** 写入远端 SDP 描述并冲刷此前缓存的远端 ICE 候选；若收到 Offer 则立即生成并回传 SDP Answer */
  async function setRemote(current: ActiveCall, sdp: string, type: 'offer' | 'answer') {
    const pc = connection;
    if (!pc) return;
    await pc.setRemoteDescription({type,sdp});
    if (connection !== pc) return;
    const queued = remoteCandidates;
    remoteCandidates = [];
    for (const candidate of queued) await pc.addIceCandidate(candidate);
    if (type === 'offer' && connection === pc) {
      await pc.setLocalDescription(await pc.createAnswer());
      if (connection === pc && pc.localDescription?.sdp && !signal('call_sdp_answer',current,{sdp:pc.localDescription.sdp})) end('unavailable');
    }
  }

  /** 处理单条入站通话信令帧：负责新来电接入、多端 client_id 归属校验及各阶段状态流转 */
  async function handle(frame: RealtimeMessage) {
    const data = frame.data;
    if (!data || typeof data.call_id !== 'string') return;
    const current = call.value;
    // 空闲态收到发往当前账号的新来电邀请：扣除网络延迟计算剩余响铃时间，并异步补齐主叫昵称
    if (frame.type === 'call_invite' && !current && data.callee_id === localAccount() &&
        typeof data.conversation_id === 'number' && typeof data.caller_id === 'number' &&
        (data.mode === 'voice' || data.mode === 'video') && typeof frame.timestamp === 'number') {
      const remaining = policy.ring_ms - Math.max(0,Date.now() - frame.timestamp);
      if (remaining <= 0) return;
      const incoming: ActiveCall = {id:data.call_id,conversationId:data.conversation_id,peerId:data.caller_id,name:'',
        mode:data.mode,role:'callee',phase:'incoming'};
      call.value = incoming;
      problem.value = null;
      timeout(incoming.id,remaining);
      void app.runWithContext(() => v2GetUserById(incoming.peerId)).then(user => {
        if (call.value?.id === incoming.id) call.value = {...call.value,name:user.display_name || user.username};
      }).catch(() => undefined);
      return;
    }
    if (!current || data.call_id !== current.id) return;
    if (frame.type === 'error') { end('failed'); return; }
    if (current.conversationId !== data.conversation_id) return;
    // 多端登录隔离：主叫忽略非本端发起的回包；被叫若发现另一终端已接听/操作该通话则本地静默清场
    if (current.role === 'caller' && data.caller_client_id !== device()) return;
    if (current.role === 'callee' && data.callee_client_id && data.callee_client_id !== device()) { clear(); return; }
    switch (frame.type) {
      case 'call_busy': clear('busy'); break;
      case 'call_unavailable': clear('unavailable'); break;
      case 'call_timeout': clear('timeout'); break;
      case 'call_reject': clear(current.role === 'caller' ? 'declined' : null); break;
      case 'call_cancel':
      case 'call_hangup': clear(); break;
      case 'call_accept': await openPeer(current); break;
      case 'call_sdp_offer':
        if (current.role === 'callee' && typeof data.sdp === 'string') {
          if (!connection) await openPeer(current);
          await setRemote(current,data.sdp,'offer');
        }
        break;
      case 'call_sdp_answer':
        if (current.role === 'caller' && typeof data.sdp === 'string') await setRemote(current,data.sdp,'answer');
        break;
      case 'call_ice': {
        const values: unknown[] = Array.isArray(data.candidates) ? data.candidates : [];
        for (const item of values) {
          if (!item || typeof item !== 'object' || !('candidate' in item) || typeof item.candidate !== 'string') continue;
          const candidate = {candidate:item.candidate,
            sdpMid:'sdp_mid' in item && typeof item.sdp_mid === 'string' ? item.sdp_mid : null,
            sdpMLineIndex:'sdp_mline_index' in item && typeof item.sdp_mline_index === 'number' ? item.sdp_mline_index : null};
          // 远端 SDP 尚未就绪前先暂存 ICE 候选，待 setRemote 设置远端描述后再统一 addIceCandidate
          if (connection?.remoteDescription) await connection.addIceCandidate(candidate);
          else remoteCandidates.push(candidate);
        }
        break;
      }
    }
  }

  /** 挂载实时通道与会话/就绪状态监听（幂等），返回卸载清理函数；通话期间实时通道断连即判定不可用 */
  function attach() {
    if (!unsubscribe) {
      // 切换账号时同步销毁通话并重置设备 ID
      stopOwnerWatch = watch(realtime.ownerRevision, () => { clear(); clientId = undefined; }, {flush:'sync'});
      stopConnectionWatch = watch(realtime.serverReady, ready => { if (!ready && call.value) clear('unavailable'); });
      unsubscribe = realtime.subscribe(frame => {
        if (!frame.type.startsWith('call_') && !(frame.type === 'error' && frame.data?.call_id)) return;
        const owner = realtime.ownerRevision.value;
        // 串行排入 frameChain，并在执行前再次比对 ownerRevision，确保切号后的滞留帧被丢弃
        frameChain = frameChain.then(() => owner === realtime.ownerRevision.value ? handle(frame) : undefined).catch(() => {
          if (call.value?.id === frame.data?.call_id) end('failed');
        });
      });
    }
    return () => {
      unsubscribe?.();
      stopOwnerWatch?.();
      stopConnectionWatch?.();
      unsubscribe = stopOwnerWatch = stopConnectionWatch = undefined;
      clear();
    };
  }

  return {call:readonly(call),localStream,remoteStream,problem,attach,start,accept,end};
}

// 按 NuxtApp 实例隔离 WebRTC 通话单例，供全局通话弹窗与聊天页共享同一会话状态
const stores = new WeakMap<object,ReturnType<typeof createCalls>>();
/** 获取绑定到当前 NuxtApp 的全局 WebRTC 通话控制器 */
export function useWebRtcCalls() {
  const app = useNuxtApp();
  let store = stores.get(app);
  if (!store) { store = createCalls(app); stores.set(app,store); }
  return store;
}
