/**
 * 时间线键盘快捷键导航与交互控制器（app/composables/useTimelineShortcuts.ts）
 * 职责：监听全局 `keydown` 并借助 `readAppShortcut` 在非输入态、无打开弹窗时解析快捷键：
 * 支持发帖（compose）与快捷键帮助（help）回调、基于 `[data-timeline-post]` 的上下条目焦点切换，
 * 以及对当前聚焦帖子触发对应的 `[data-timeline-action="..."]` 操作按钮。
 */
import type { Ref } from 'vue';
import { useEventListener } from '@vueuse/core';
import { readAppShortcut } from '@/utils/app-shortcuts';

// 用于识别当前焦点位于可编辑控件或下拉/列表菜单内，避免拦截正常文字输入与组件原生键盘导航
const textControls = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="listbox"], [role="menu"], [role="slider"]';
const postSelector = '[data-timeline-post]';

/**
 * 为时间线容器注册键盘快捷键监听。
 *
 * @param timeline 时间线列表容器 DOM 引用
 * @param enabled 外部开关（如当前标签页处于激活状态时为 true）
 * @param actions 全局动作回调（打开发帖框与快捷键帮助）
 */
export function useTimelineShortcuts(
  timeline: Ref<HTMLElement | null>,
  enabled: Readonly<Ref<boolean>>,
  actions: { compose: () => void; help: () => void }
) {
  useEventListener('keydown', event => {
    if (!enabled.value) return;
    const focused = document.activeElement;
    const action = readAppShortcut(event, {
      editable: !!focused?.closest(textControls),
      modalOpen: !!document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')
    });
    // palette 交由全局命令面板自行处理，此处仅消费时间线相关动作
    if (!timeline.value || !action || action === 'palette') return;
    if (action === 'compose' || action === 'help') {
      event.preventDefault();
      actions[action]();
      return;
    }
    const posts = Array.from(timeline.value.querySelectorAll<HTMLElement>(postSelector));
    if (posts.length === 0) return;
    const current = focused?.closest<HTMLElement>(postSelector);
    const index = current ? posts.indexOf(current) : -1;
    // 上下切帖：尚未聚焦任何帖子时，next 落到首条、previous 落到末条，随后无跳动聚焦并滚入视口
    if (action === 'next' || action === 'previous') {
      const nextIndex = index < 0
        ? action === 'next' ? 0 : posts.length - 1
        : index + (action === 'next' ? 1 : -1);
      const next = posts[nextIndex];
      if (!next) return;
      event.preventDefault();
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: 'nearest' });
      return;
    }
    // 对当前聚焦帖子派发点赞/转发/回复/收藏等快捷点击（忽略禁用按钮）
    const button = posts[index]?.querySelector<HTMLButtonElement>(`button[data-timeline-action="${action}"]:not(:disabled)`);
    if (!button) return;
    event.preventDefault();
    button.click();
  });
}
