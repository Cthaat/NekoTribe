/**
 * 剪贴板复制反馈状态管理（app/composables/useCopyFeedback.ts）
 * 职责：记录当前刚完成复制的条目键 `copiedKey`，在指定时长后自动复原提示状态；
 * 支持自定义写入函数以便测试或降级，并在组件卸载时自动清理未到期定时器。
 */
import { getCurrentInstance, onUnmounted, ref, readonly } from 'vue';

/**
 * 创建带自动复原计时器的复制反馈控制器。
 *
 * @param durationMs 成功态保持时长（毫秒），默认 1800ms
 */
export function useCopyFeedback(durationMs = 1800) {
  const copiedKey = ref<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  /** 清除待触发的复原定时器 */
  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  /** 立即清除计时器与已复制状态 */
  function reset(): void {
    clearTimer();
    copiedKey.value = null;
  }

  /** 标记指定 key 进入已复制态，并在 durationMs 后自动复位（仅当仍为同一 key） */
  function markCopied(key: string): void {
    clearTimer();
    copiedKey.value = key;
    timer = setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = null;
      timer = null;
    }, durationMs);
  }

  /** 判断指定 key 当前是否处于“已复制”视觉反馈期 */
  function isCopied(key: string): boolean {
    return copiedKey.value === key;
  }

  /** 将非空文本写入剪贴板，成功后触发对应 key 的反馈状态并返回是否成功 */
  async function copyText(
    key: string,
    text: string,
    write: (value: string) => Promise<void> = value => navigator.clipboard.writeText(value)
  ): Promise<boolean> {
    if (!text) return false;
    try {
      await write(text);
      markCopied(key);
      return true;
    } catch {
      return false;
    }
  }

  // 仅在组件上下文中注册卸载清理，允许在纯工具/测试场景独立调用
  if (getCurrentInstance()) {
    onUnmounted(reset);
  }

  return {
    copiedKey: readonly(copiedKey),
    isCopied,
    markCopied,
    copyText,
    reset
  };
}
