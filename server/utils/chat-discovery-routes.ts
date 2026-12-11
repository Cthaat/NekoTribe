export function callHistoryDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_CALL_HISTORY_DRAFT === '1';
}

export function isCallHistoryPath(path: string): boolean {
  return /^\/api\/v2\/calls\/history\/?$/.test(path);
}

export function chatSearchDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_CHAT_SEARCH_DRAFT === '1';
}

export function isChatSearchPath(path: string): boolean {
  return /^\/api\/v2\/chat\/messages\/search\/?$/.test(path);
}

export function isB22ChannelPath(path: string): boolean {
  return /^\/api\/v2\/chat\/(?:channels|groups|messages)(?:\/|$)/.test(path);
}

export function isChatThreadPath(path: string): boolean {
  return /^\/api\/v2\/chat\/channels\/[^/]+\/messages\/[^/]+\/thread\/?$/.test(path);
}
