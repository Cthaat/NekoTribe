<!--
  全局 WebRTC 音视频通话弹窗与悬浮画中画组件（WebRtcCallDialog）：
  接入 `useWebRtcCalls` 管理呼入/接听/通话中/挂断完整生命周期，支持视频双流预览、最小化悬浮窗（PiP）切换、
  浏览器自动播放拦截兜底按钮，以及非聊天独立文档（`chatDocument`）场景下的跨页回拨跳转与文档重载恢复。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch, watchEffect } from 'vue';
import { Maximize2, Minimize2, Phone, PhoneOff } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useWebRtcCalls } from '@/composables/useWebRtcCalls';
import { isChatPath } from '#shared/utils/chat-document';

const { t } = useAppLocale();
const chatDocument = useChatDocument();
const route = useRoute();
const localePath = useLocalePath();
const { call, localStream, remoteStream, problem, attach, accept, end } = useWebRtcCalls();
const localVideo = ref<HTMLVideoElement | null>(null);
const minimized = ref(false);
const restoreButton = ref<HTMLButtonElement>();
const fullVideo = ref<HTMLVideoElement>();
const pipVideo = ref<HTMLVideoElement>();
// 独立 audio 元素承载远端音频播放，视频元素统一 muted 避免双轨混音
const remoteMedia = ref<HTMLMediaElement | null>(null);
// 当浏览器自动播放策略阻止远端音频播放时置为 true，以呈现手动解锁播放按钮
const needsPlayback = ref(false);
// 新通话到来时自动展开为完整弹窗
watch(() => call.value?.id, () => { minimized.value = false; });
let release: (() => void) | undefined;
// 若处于聊天独立文档模式下且通话已结束、路由也已离开聊天路径，则整页刷新以还原普通文档环境
watch([call, () => route.path], ([current, path]) => {
  if (!current && chatDocument.value && !isChatPath(path)) location.reload();
});

/** 非聊天文档收到来电时，先结束当前来电态并导航到对应会话页发起回拨 */
function openChatForCallback() {
  const conversation = call.value?.conversationId;
  end();
  void navigateTo(localePath({ path: '/chat', query: { conversation } }));
}

// 挂载时挂载信令监听器，卸载时兜底挂断并解绑避免泄漏媒体轨道
onMounted(() => { release = attach(); });
onBeforeUnmount(() => { end(); release?.(); });
// 将通话异常（权限拒绝、设备不可用、信令失败等）转为 toast 提示并消费错误状态
watch(problem, value => {
  if (!value) return;
  toast.error(t(`chat.calls.problem.${value}`));
  problem.value = null;
});

/** 尝试播放远端音轨；若被浏览器 Autoplay Policy 拒绝，则展示手动播放兜底按钮 */
function playRemote() {
  const media = remoteMedia.value;
  if (!media) return;
  void media.play().then(() => { needsPlayback.value = false; }).catch(() => {
    if (remoteMedia.value === media) needsPlayback.value = true;
  });
}

// 同步远端视频流到主弹窗与最小化 PiP 两个 video 节点，切换形态时不丢失画面
watchEffect(() => {
  for (const video of [fullVideo.value, pipVideo.value]) {
    if (video) video.srcObject = remoteStream.value;
  }
});
// 同步本地预览摄像头流
watchEffect(() => { if (localVideo.value) localVideo.value.srcObject = localStream.value; });
// 远端媒体流到达或变更时重新绑定 audio 并触发播放尝试
watchEffect(() => {
  if (!remoteMedia.value) return;
  const stream = remoteStream.value;
  remoteMedia.value.srcObject = stream;
  needsPlayback.value = false;
  if (stream) playRemote();
});
</script>

<template>
  <audio v-if="call" ref="remoteMedia" autoplay />
  <Dialog :open="call !== null && !minimized" @update:open="open => { if (!open) end() }">
    <DialogContent v-if="call" class="sm:max-w-xl"
      @close-auto-focus="event => { if (minimized) { event.preventDefault(); restoreButton?.focus() } }">
      <DialogHeader>
        <DialogTitle class="pr-8">{{ t(call.mode === 'voice' ? 'chat.calls.voiceTitle' : 'chat.calls.videoTitle') }}</DialogTitle>
        <DialogDescription>
          {{ call.name || t('chat.calls.account', { id: call.peerId }) }} · {{ t(`chat.calls.phase.${call.phase}`) }}
        </DialogDescription>
      </DialogHeader>
      <!-- 视频通话双画面区：远端主画面 + 右下角本地小窗 -->
      <div v-if="call.mode === 'video' && (localStream || remoteStream)" class="relative aspect-video overflow-hidden rounded-lg bg-neutral-950">
        <video ref="fullVideo" autoplay muted playsinline class="h-full w-full object-contain" :aria-label="t('chat.calls.peerVideo')" />
        <video v-if="localStream" ref="localVideo" autoplay muted playsinline
          class="absolute bottom-2 right-2 w-1/4 rounded border border-white/20 object-cover" :aria-label="t('chat.calls.localVideo')" />
      </div>
      <Button v-if="call.phase === 'active' || call.phase === 'connecting'" variant="outline" @click="minimized = true">
        <Minimize2 class="size-4" />{{ t('chat.calls.minimize') }}
      </Button>
      <Button v-if="needsPlayback" type="button" variant="outline" @click="playRemote">{{ t('chat.calls.playAudio') }}</Button>
      <!-- 底部通话操作：来电态区分 chatDocument 直接接听或跳转回拨，其余阶段提供挂断/取消 -->
      <DialogFooter>
        <template v-if="call.phase === 'incoming'">
          <Button type="button" variant="outline" @click="end()"><PhoneOff class="h-4 w-4" />{{ t('chat.calls.reject') }}</Button>
          <Button v-if="chatDocument" type="button" @click="accept"><Phone class="h-4 w-4" />{{ t('chat.calls.accept') }}</Button>
          <Button v-else type="button" @click="openChatForCallback">{{ t('chat.calls.openForCallback') }}</Button>
        </template>
        <Button v-else type="button" variant="destructive" @click="end()">
          <PhoneOff class="h-4 w-4" />
          {{ t(call.phase === 'active' || call.phase === 'connecting' ? 'chat.calls.hangup' : 'common.cancel') }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  <aside v-if="call && minimized" class="call-pip liquid-glass-popover fixed right-3 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-50 w-52 max-w-[calc(100vw-1.5rem)] rounded-2xl p-2 md:bottom-5 md:right-5"
    :aria-label="t('chat.calls.restore')">
    <video v-if="call.mode === 'video'" ref="pipVideo" autoplay muted playsinline
      class="mb-1 aspect-video w-full rounded-lg bg-neutral-950 object-contain" :aria-label="t('chat.calls.peerVideo')" />
    <div class="flex items-center gap-1">
      <button ref="restoreButton" type="button" class="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-start text-sm" :aria-label="t('chat.calls.restore')" @click="minimized = false">
        <Maximize2 class="size-4 shrink-0" /><span class="truncate">{{ call.name || t('chat.calls.account', { id: call.peerId }) }}</span>
      </button>
      <Button type="button" size="icon" variant="destructive" :aria-label="t('chat.calls.hangup')" @click="end()"><PhoneOff class="size-4" /></Button>
    </div>
    <Button v-if="needsPlayback" type="button" variant="outline" @click="playRemote">{{ t('chat.calls.playAudio') }}</Button>
  </aside>
</template>
