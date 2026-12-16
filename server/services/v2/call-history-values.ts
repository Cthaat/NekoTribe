/**
 * 通话历史共享契约常量与基础类型守卫（v2）。
 * 统一提供 90 天数据保留期、Oracle UTC 时钟 SQL 片段以及 `call_id`/通话模式/通话终态结果校验，
 * 供 `call-history-read.ts`、`call-history-persistence.ts`、`call-terminal-fact.ts` 和 `call-redis-wire.ts` 复用。
 */
/** 通话历史与重放抑制记录的统一保留时长（Oracle INTERVAL 表达式）。 */
export const callHistoryRetention = "INTERVAL '90' DAY";
/** Oracle 端统一 UTC 基准时钟表达式。 */
export const oracleCallClock = 'SYS_EXTRACT_UTC(SYSTIMESTAMP)';

/** 校验值是否为标准 36 位小写连字符 UUID（同时用于 call_id 与 client_id）。 */
export function isCallId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}

/** 校验通话媒体模式是否为 `voice` 或 `video`。 */
export function isCallMode(value: unknown): value is 'voice' | 'video' {
  return value === 'voice' || value === 'video';
}

/** 通话进入终态后的合法结果枚举。 */
export type CallOutcome = 'completed' | 'declined' | 'canceled' | 'missed' | 'disconnected';

/** 校验通话终态结果是否属于允许枚举集合。 */
export function isCallOutcome(value: unknown): value is CallOutcome {
  return value === 'completed' || value === 'declined' || value === 'canceled' ||
    value === 'missed' || value === 'disconnected';
}
