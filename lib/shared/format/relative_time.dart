// 社交时间格式化工具：将后端返回的 ISO-8601 时间戳转换为简明相对时间或完整本地时间。
// 上游供动态卡片、评论、通知与详情页头部调用；不依赖 `intl` 初始化，确保在轻量 Widget 测试中直接可用。

import 'dart:ui';

// 英文月份缩写映射表（索引 0-11 对应 1-12 月），替代 `intl` DateFormat 以减少依赖与初始化成本。
const _enMonths = <String>[
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/// 将 ISO-8601 时间戳格式化为简明社交相对时间（如中文“刚刚/3小时/11月21日”或英文“now/3h/Nov 21”）。
///
/// 解析失败时降级返回原始 `iso` 字符串；可选参数 `now` 用于测试注入基准时间。
/// Formats an ISO timestamp as concise social relative time ("刚刚", "3小时", "11月21日")
/// without requiring `intl` locale data initialization in bare widget tests.
String formatRelativeTime(String iso, {required Locale locale, DateTime? now}) {
  final parsed = DateTime.tryParse(iso);
  if (parsed == null) return iso;
  // 统一转换到设备本地时区再计算相对差值，避免 UTC 与本地时区混算。
  final local = parsed.toLocal();
  final current = (now ?? DateTime.now()).toLocal();
  final diff = current.difference(local);
  final isZh = locale.languageCode.toLowerCase().startsWith('zh');

  // 时钟偏差导致的未来时间（diff 为负）或不足 1 分钟统一归类为“刚刚”/`now`。
  if (diff.isNegative || diff.inSeconds < 60) {
    return isZh ? '刚刚' : 'now';
  }
  if (diff.inMinutes < 60) {
    final m = diff.inMinutes;
    return isZh ? '$m分钟' : '${m}m';
  }
  if (diff.inHours < 24) {
    final h = diff.inHours;
    return isZh ? '$h小时' : '${h}h';
  }
  if (diff.inDays < 7) {
    final d = diff.inDays;
    return isZh ? '$d天' : '${d}d';
  }
  // 超过 7 天转为日历日期：同一年份省略年份以保持信息流紧凑，跨年补全完整年份。
  if (local.year == current.year) {
    return isZh
        ? '${local.month}月${local.day}日'
        : '${_enMonths[local.month - 1]} ${local.day}';
  }
  return isZh
      ? '${local.year}年${local.month}月${local.day}日'
      : '${_enMonths[local.month - 1]} ${local.day}, ${local.year}';
}

/// 将 ISO-8601 时间戳格式化为完整本地日期与时间，用于悬浮提示与详情页头部。
///
/// 中文语境使用 24 小时制，英文语境使用 12 小时制（AM/PM）；解析失败时返回原始 `iso`。
/// Full date and time for hover tooltips and detail focus headers.
String formatFullTimestamp(String iso, {required Locale locale}) {
  final parsed = DateTime.tryParse(iso);
  if (parsed == null) return iso;
  final local = parsed.toLocal();
  final isZh = locale.languageCode.toLowerCase().startsWith('zh');
  final hh = local.hour.toString().padLeft(2, '0');
  final mm = local.minute.toString().padLeft(2, '0');
  if (isZh) {
    return '${local.year}年${local.month}月${local.day}日 $hh:$mm';
  }
  // 英文 12 小时制转换：午夜 0 点与正午 12 点取模为 0，均显示为 12。
  final period = local.hour >= 12 ? 'PM' : 'AM';
  final h12 = local.hour % 12 == 0 ? 12 : local.hour % 12;
  return '$h12:$mm $period · ${_enMonths[local.month - 1]} ${local.day}, ${local.year}';
}
