// 认证表单输入（邮箱、密码、注册名称）的跨端一致裁剪与格式校验工具。
// 与 Nuxt 前端、Go 网关及 Rust 后端的 v2 认证校验口径保持一致，
// 防止因空白字符集或邮箱正则差异造成客户端放行但服务端拒收。

// Match the existing Nuxt/Go/Rust JS trim set, including BOM, excluding NEL.
final _v2Trim = RegExp(
  r'^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$',
);

/// 按与 JS `String.prototype.trim` 对齐的空白字符集（含 BOM、排除 NEL）去除首尾空白。
String trimAuthInput(String value) => value.replaceAll(_v2Trim, '');

/// 校验新密码在按 v2 规则裁剪首尾空白后长度至少为 6 位。
bool validNewPassword(String value) => trimAuthInput(value).length >= 6;

// 与后端一致的邮箱校验正则：禁止以点号开头或包含连续点号，要求合法域名与至少两位顶级域。
final _emailPattern = RegExp(
  r"^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$",
  caseSensitive: false,
);

/// 校验裁剪后的邮箱地址是否符合 v2 认证邮箱格式。
bool validNewEmail(String value) =>
    _emailPattern.hasMatch(trimAuthInput(value));

/// 校验裁剪后的注册显示名称长度至少为 2 个字符。
bool validRegistrationName(String value) => trimAuthInput(value).length >= 2;
