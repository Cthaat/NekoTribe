import { getCurrentInstance, onUnmounted, ref, readonly } from 'vue';

export function useCopyFeedback(durationMs = 1800) {
  const copiedKey = ref<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function reset(): void {
    clearTimer();
    copiedKey.value = null;
  }

  function markCopied(key: string): void {
    clearTimer();
    copiedKey.value = key;
    timer = setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = null;
      timer = null;
    }, durationMs);
  }

  function isCopied(key: string): boolean {
    return copiedKey.value === key;
  }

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
