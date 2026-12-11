export const callHistoryRetention = "INTERVAL '90' DAY";
export const oracleCallClock = 'SYS_EXTRACT_UTC(SYSTIMESTAMP)';

export function isCallId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}

export function isCallMode(value: unknown): value is 'voice' | 'video' {
  return value === 'voice' || value === 'video';
}

export type CallOutcome = 'completed' | 'declined' | 'canceled' | 'missed' | 'disconnected';

export function isCallOutcome(value: unknown): value is CallOutcome {
  return value === 'completed' || value === 'declined' || value === 'canceled' ||
    value === 'missed' || value === 'disconnected';
}
