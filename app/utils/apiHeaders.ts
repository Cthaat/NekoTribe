import observability from '../../specifications/requirements/observability.json' with { type: 'json' };

const requestIdPattern = new RegExp(observability.requestIdPattern);
const requestIdHeader = observability.requestIdHeader.toLowerCase();

/** Accept one server correlation ID. Never substitute the outgoing ID or response body. */
export function responseRequestId(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') return;
  try {
    let value: unknown;
    if ('get' in headers && typeof headers.get === 'function') {
      value = headers.get(requestIdHeader);
    } else {
      const names = Object.keys(headers).filter(key => key.toLowerCase() === requestIdHeader);
      if (names.length !== 1) return;
      value = (headers as Record<string, unknown>)[names[0]!];
    }
    // Fetch joins repeated values with a comma. The contract also rejects whitespace and controls.
    if (typeof value === 'string' && requestIdPattern.exec(value)?.[0] === value) return value;
  } catch {
    // An unreadable header must not hide the original HTTP error.
  }
}

export function withJsonAccept(
  headers: Readonly<Record<string, string>> = {}
): Record<string, string> {
  const result = { ...headers };
  if (
    !Object.keys(result).some(
      key => key.toLowerCase() === 'accept'
    )
  ) {
    result.Accept = 'application/json';
  }
  return result;
}
