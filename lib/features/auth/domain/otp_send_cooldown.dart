// 一次性验证码（OTP）发送冷却计时器与 429 限流退避时长提取工具。
// 供注册页与找回密码页复用：成功发送或命中后端频率限制时启动每秒倒计时，防止重复触发发送接口，
// 并在页面销毁时通过 `cancel` 释放定时器资源。

import 'dart:async';

import '../../../core/network/api_exception.dart';

/// 默认 OTP 重发冷却时长（秒）。
const otpSendCooldownSeconds = 60;

/// 从请求异常中解析 HTTP 429 限流建议等待秒数；非 429 返回 null，越界或缺失 `Retry-After` 时回退默认值。
int? otpRetryDelay(Object error) {
  if (error is! ApiException || error.statusCode != 429) return null;
  final seconds = error.retryAfterSeconds;
  // 限制单次客户端冷却在 [1, 3600] 秒区间内，避免服务端异常头值导致按钮永久锁定
  return seconds != null && seconds >= 1 && seconds <= 3600
      ? seconds
      : otpSendCooldownSeconds;
}

/// 轻量级 OTP 重发冷却状态机，维护剩余秒数并通过回调驱动 UI 刷新。
class OtpSendCooldown {
  Timer? _timer;

  /// 当前剩余冷却秒数；为 0 表示可重新请求发送验证码。
  int remaining = 0;

  /// 重置并启动 `seconds` 秒倒计时，每秒回调 `onChanged` 通知界面重绘，归零后自动停止定时器。
  void start(int seconds, void Function() onChanged) {
    cancel();
    remaining = seconds;
    _timer = Timer.periodic(const Duration(seconds: 1), (timer) {
      remaining = seconds > timer.tick ? seconds - timer.tick : 0;
      if (remaining == 0) cancel();
      onChanged();
    });
  }

  /// 停止当前倒计时定时器并将剩余秒数归零（供重新计时或 State.dispose 清理调用）。
  void cancel() {
    _timer?.cancel();
    _timer = null;
    remaining = 0;
  }
}
