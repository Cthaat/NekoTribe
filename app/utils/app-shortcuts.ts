/**
 * 全局应用键盘快捷键解析器。
 * 区分跨上下文生效的命令面板组合键（Ctrl/Cmd+K）与仅在非编辑/非弹窗场景生效的时间线单键快捷键，
 * 并屏蔽输入法组合态、按键长按重复及非法修饰键组合，防止误触。
 */

/** 解析快捷键所需的最小 `KeyboardEvent` 字段子集，便于在单测中构造轻量事件对象。 */
type ShortcutEvent = Pick<KeyboardEvent,
  'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'isComposing' | 'defaultPrevented' | 'repeat'
>;

/** 非编辑态时间线单键快捷键到语义动作名的映射表。 */
const timelineKeys = {
  j: 'next',
  k: 'previous',
  l: 'like',
  b: 'bookmark',
  r: 'reply',
  n: 'compose',
  '?': 'help'
} as const;

/**
 * 根据键盘事件与当前页面交互上下文（是否处于可编辑控件、是否存在打开的弹窗）解析对应快捷键动作；
 * 未命中或被当前上下文屏蔽时返回 null。
 */
export function readAppShortcut(
  event: ShortcutEvent,
  context: { editable?: boolean; modalOpen?: boolean } = {}
) {
  // 已被组件拦截、正在 IME 拼写输入、按下 Alt 或长按自动重复触发的事件一律忽略。
  if (event.defaultPrevented || event.isComposing || event.altKey || event.repeat) return null;
  const key = event.key.toLowerCase();
  // Ctrl+K 或 Cmd+K（两者互斥且无 Shift）作为全局命令面板入口，不受输入框或弹窗焦点限制。
  if (!event.shiftKey && event.ctrlKey !== event.metaKey && key === 'k') return 'palette';
  // 时间线单键快捷键禁止在携带 Ctrl/Meta、聚焦输入框或打开模态框时触发。
  if (event.ctrlKey || event.metaKey || context.editable || context.modalOpen) return null;
  // 除需按 Shift 输入的 '?' 外，其余单键均不允许附带 Shift。
  if (event.shiftKey && key !== '?') return null;
  // 使用 Object.hasOwn 防止按键名命中 Object.prototype 属性（如 'toString'）。
  return Object.hasOwn(timelineKeys, key) ? timelineKeys[key as keyof typeof timelineKeys] : null;
}
