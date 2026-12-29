export interface ExportFailure {
  errorCode: 'EXPORT_FAILED' | null;
  failedAt: string | null;
}

// Only public wire values may reach clients, even during mixed-version deployments.
export function exportFailure(status: unknown, code: unknown, timestamp: unknown): ExportFailure {
  const failed = status === 'failed';
  const utc = failed && typeof timestamp === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(timestamp) &&
    Number.isFinite(Date.parse(timestamp)) && new Date(timestamp).toISOString().slice(0, 19) === timestamp.slice(0, 19);
  return {
    errorCode: failed && code === 'EXPORT_FAILED' ? code : null,
    failedAt: utc ? timestamp : null
  };
}
