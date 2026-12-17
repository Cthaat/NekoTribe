/**
 * 严格带时区时间戳解析工具。
 * 职责：对 RFC 3339 / ISO-8601 时间字符串执行严格公历合法性校验（含闰年与各月天数），
 * 并输出微秒级 UTC `bigint` 时间戳以与 Dart/Flutter 客户端保持跨端精度一致。
 */

/**
 * 严格解析必须携带 `Z` 或 `±HH:MM` 时区偏移的时间戳并返回 UTC 微秒级 `bigint`。
 * 相比原生 `Date.parse`，本函数会拦截诸如 `2025-02-30` 等被 JS 自动进位容错的非法日期，
 * 并将小数秒统一截断或右侧补零至 6 位微秒精度；格式或日历范围不合法时抛出 `Invalid timestamp`。
 */
/** Calendar-checked zoned timestamp; match Dart's microsecond precision. */
export function parseStrictTimestamp(value: unknown): bigint {
  // 强制要求完整日期、时间、可选 1~9 位小数秒及显式时区（Z 或 ±HH:MM）
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(typeof value === 'string' ? value : '');
  if (!match) throw new Error('Invalid timestamp');
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6]);
  const offsetHour = Number(match[9] ?? 0), offsetMinute = Number(match[10] ?? 0);
  // 按格里高利历规则计算闰年与当月最大天数，拒绝溢出日期
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]!
    || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) throw new Error('Invalid timestamp');
  // 使用 setUTCFullYear 避免 Date.UTC 将 00..99 年份映射为 1900..1999
  // setUTCFullYear avoids Date.UTC's special interpretation of years 00..99.
  const instant = new Date(0);
  instant.setUTCFullYear(year, month - 1, day);
  instant.setUTCHours(hour, minute, second, 0);
  // 将本地时刻减去时区偏移换算为 UTC 毫秒，再拼接截断/补齐至 6 位的小数微秒
  const offset = (offsetHour * 60 + offsetMinute) * (match[8] === '-' ? -1 : 1);
  const micros = (match[7] ?? '').padEnd(6, '0').slice(0, 6);
  return BigInt(instant.getTime() - offset * 60_000) * 1000n + BigInt(micros);
}
