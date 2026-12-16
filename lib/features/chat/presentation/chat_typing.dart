// 聊天“正在输入”状态控制器。
// 负责私信与频道两种作用域下的输入态收发协调：本地侧通过冷却窗节流与 5 秒空闲自动停报控制推送频率；
// 远端侧对实时事件执行字段白名单校验、时间戳防乱序过滤及 5 秒 TTL 自动过期清理，并通知页面刷新提示文案。

import 'dart:async';

import '../../realtime/data/realtime_service.dart' show chatTypingInterval;

/// “正在输入”事件所属的会话作用域及对应的协议 ID 字段名。
enum ChatTypingScope {
  direct('conversation_id'),
  channel('channel_id');

  const ChatTypingScope(this.idField);
  /// 协议 payload 中标识目标会话或频道的字段键名。
  final String idField;
}

/// 单个聊天页面实例对应的输入状态状态机，同时处理本地节流上报与远端状态聚合。
class ChatTyping {
  ChatTyping({
    required this.scope,
    required this.scopeId,
    required this.ownId,
    required this.send,
    required this.onChange,
  });

  /// 本地空闲停报与远端输入态展示的统一生存期（5 秒）。
  static const _ttl = Duration(milliseconds: 5000);
  static const _start = 'typing_start', _stop = 'typing_stop';
  final ChatTypingScope scope;
  final int Function() scopeId;
  final int? Function() ownId;
  final bool Function(Map<String, dynamic>) send;
  /// 当 `hasRemoteTyping` 从空变非空或从非空变空时触发的视图刷新回调。
  final void Function() onChange;

  /// 记录各远端用户最近已采纳事件的 `(timestamp, started)`，用于丢弃乱序与回退包。
  final _latest = <int, ({int timestamp, bool started})>{};
  /// 当前仍在输入中的远端用户及其对应的 TTL 过期定时器。
  final _remote = <int, Timer>{};
  Timer? _startCooldown, _stopCooldown, _idle;
  /// 页面可见性及是否已向服务端成功宣告过 `typing_start`。
  bool _visible = false, _announced = false;
  /// 冷却期间暂存的待补发开始/停止标志。
  bool _startPending = false, _stopPending = false;

  /// 当前会话内是否至少有一名其他用户正在输入。
  bool get hasRemoteTyping => _remote.isNotEmpty;

  /// 消费实时事件；非 typing 事件返回 `false` 以便上层继续分发，typing 事件均返回 `true`（含丢弃的非法/过期事件）。
  bool receive(Map<String, dynamic> event) {
    final type = event['type'];
    if (type != _start && type != _stop) return false;
    final data = event['data'];
    final timestamp = event['timestamp'];
    // 严格校验 payload 结构、非负时间戳、目标会话匹配以及白名单字段集。
    if (data is! Map ||
        timestamp is! int ||
        timestamp < 0 ||
        data[scope.idField] is! int ||
        data[scope.idField] != scopeId() ||
        !data.keys.every(
          (key) =>
              key == scope.idField || key == 'user_id' || key == 'server_id',
        )) {
      return true;
    }
    final user = data['user_id'];
    final self = ownId();
    // 忽略未登录态、非法用户 ID 以及当前用户自己发出的回显事件。
    if (self == null ||
        user is! int ||
        user <= 0 ||
        user > 9007199254740991 ||
        user == self) {
      return true;
    }
    final started = type == _start;
    final previous = _latest[user];
    // 丢弃旧时间戳事件；同一时间戳下若先前已是 stop 或当前为 start 则不覆盖，确保 stop 优先。
    if (previous != null &&
        (timestamp < previous.timestamp ||
            (timestamp == previous.timestamp &&
                (started || !previous.started)))) {
      return true;
    }
    _latest[user] = (timestamp: timestamp, started: started);
    // 页面不可见时仅更新最新水位记录，不激活展示定时器。
    if (!_visible) return true;
    if (started) {
      final wasEmpty = _remote.isEmpty;
      _remote.remove(user)?.cancel();
      _remote[user] = Timer(_ttl, () => _remove(user));
      if (wasEmpty) onChange();
    } else {
      _remove(user);
    }
    return true;
  }

  /// 移除指定用户的输入态并取消其 TTL 定时器，若活跃集合因此清空则触发 `onChange`。
  void _remove(int user) {
    final timer = _remote.remove(user);
    timer?.cancel();
    if (timer != null && _remote.isEmpty) onChange();
  }

  /// 更新页面可见状态；页面退后台或失焦时立刻停报本地输入并清空远端提示。
  void setVisible(bool visible) {
    if (_visible == visible) return;
    _visible = visible;
    if (!visible) {
      stop();
      _clearRemote();
    }
  }

  /// 响应本地输入框文本变化：空文本触发停报，非空文本刷新 5 秒空闲定时并节流上报开始。
  void input(bool hasText) {
    if (!_visible) return;
    if (!hasText) {
      stop();
      return;
    }
    _stopPending = false;
    _startPending = true;
    _idle?.cancel();
    _idle = Timer(_ttl, stop);
    _sendStart();
  }

  /// 结束本地输入态：取消空闲超时与挂起开始；仅在先前已成功宣告过开始时才补发 `typing_stop`。
  void stop() {
    _idle?.cancel();
    _idle = null;
    _startPending = false;
    if (!_announced) return;
    _stopPending = true;
    _sendStop();
  }

  /// 按当前作用域打包并发送 typing 控制事件。
  bool _send(String type) => send({
    'type': type,
    'data': {scope.idField: scopeId()},
  });

  /// 受 `chatTypingInterval` 冷却窗保护地发送 `typing_start`，冷却结束时自动冲刷期间积压的输入。
  void _sendStart() {
    if (!_visible || !_startPending || _startCooldown != null) return;
    _startPending = false;
    if (!_send(_start)) return;
    _announced = true;
    _startCooldown = Timer(chatTypingInterval, () {
      _startCooldown = null;
      _sendStart();
    });
  }

  /// 受 `chatTypingInterval` 冷却窗保护地发送 `typing_stop`，确保高频启停不超出服务端限流。
  void _sendStop() {
    if (!_stopPending || _stopCooldown != null) return;
    _stopPending = _announced = false;
    if (!_send(_stop)) return;
    _stopCooldown = Timer(chatTypingInterval, () {
      _stopCooldown = null;
      _sendStop();
    });
  }

  /// 取消所有远端用户过期定时器并清空活跃集合，可选通知 UI 刷新。
  void _clearRemote({bool notify = true}) {
    if (_remote.isEmpty) return;
    for (final timer in _remote.values) {
      timer.cancel();
    }
    _remote.clear();
    if (notify) onChange();
  }

  /// 彻底重置所有本地/远端定时器、冷却窗与乱序缓存，供切会话或切账号时调用。
  void reset({bool notify = true}) {
    _startCooldown?.cancel();
    _stopCooldown?.cancel();
    _idle?.cancel();
    _startCooldown = _stopCooldown = _idle = null;
    _announced = _startPending = _stopPending = false;
    _latest.clear();
    _clearRemote(notify: notify);
  }
}
