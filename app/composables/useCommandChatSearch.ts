/**
 * 全局命令面板到聊天页的搜索交接状态（app/composables/useCommandChatSearch.ts）
 * 职责：通过 Nuxt `useState` 在命令面板与聊天视图间传递待执行搜索词，
 * 同时附带触发者 `owner` 用户 ID，防止切换账号后误消费上一用户的待查关键词。
 */
export function useCommandChatSearch() {
  return useState<{ query: string; owner: number } | null>('command-chat-search', () => null);
}
