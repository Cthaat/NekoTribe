import { nextTick, type Ref } from 'vue';

/**
 * For modal Reka Dialogs without a DialogTrigger (including menu commands).
 * DialogContent's FocusScope owns Tab/Shift+Tab and its topmost layer dispatches
 * escapeKeyDown. Do not add document listeners that would dismiss outer layers.
 */
export function useFocusRestore(open: Ref<boolean>) {
  let opener: HTMLElement | null = null;
  let generation = 0;

  function show(trigger?: EventTarget | null): void {
    if (open.value) return;
    generation++;
    const target = trigger ?? (typeof document === 'undefined' ? null : document.activeElement);
    opener = typeof HTMLElement !== 'undefined' && target instanceof HTMLElement ? target : null;
    open.value = true;
  }

  function onEscapeKeyDown(event: KeyboardEvent): void {
    if (!open.value || event.defaultPrevented) return;
    event.preventDefault();
    if (!event.isComposing) open.value = false;
  }

  async function onCloseAutoFocus(event: Event): Promise<void> {
    if (open.value || event.defaultPrevented || !opener) return;
    const target = opener;
    const revision = generation;
    const scope = event.target;
    opener = null;
    event.preventDefault();
    await nextTick();
    if (revision !== generation || open.value || !target.isConnected ||
        target.matches(':disabled') || target.closest('[inert], [hidden]')) return;
    const doc = target.ownerDocument;
    const active = doc.activeElement;
    // A newer dialog or a navigation may already have moved focus elsewhere.
    if (active && active !== doc.body && !(scope instanceof HTMLElement && scope.contains(active))) return;
    target.focus({ preventScroll: true });
  }

  return { show, onEscapeKeyDown, onCloseAutoFocus };
}
