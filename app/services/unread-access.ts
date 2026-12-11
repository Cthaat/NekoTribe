// Capture the owner at request start: an old authorization receipt cannot
// invalidate the new account even if the user switches away and back.
export const unreadAccessObservers = new WeakMap<object, () => void>();

export function captureUnreadAccess(app: object, path: string, method: string) {
  const owner = unreadAccessObservers.get(app);
  if (!owner || !/^\/api\/v2\/(?:moderation|groups|chat)(?:\/|$)/.test(path)) return;
  const leaving = method === 'DELETE' && /^\/api\/v2\/groups\/\d+(?:\/members\/current)?$/.test(path);
  return (status: number) => {
    if ((status === 403 || (leaving && status >= 200 && status < 300)) &&
        unreadAccessObservers.get(app) === owner) owner();
  };
}
