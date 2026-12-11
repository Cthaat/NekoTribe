export function isChatThreadPath(path: string): boolean {
  return /^\/api\/v2\/chat\/channels\/[^/]+\/messages\/[^/]+\/thread\/?$/.test(path);
}
