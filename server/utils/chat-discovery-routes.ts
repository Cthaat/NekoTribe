export function chatSearchDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_CHAT_SEARCH_DRAFT === '1';
}

export function isChatSearchPath(path: string): boolean {
  return /^\/api\/v2\/chat\/messages\/search\/?$/.test(path);
}

export function isChatThreadPath(path: string): boolean {
  return /^\/api\/v2\/chat\/channels\/[^/]+\/messages\/[^/]+\/thread\/?$/.test(path);
}
