/**
 * 媒体画廊灯箱状态与焦点回溯控制器（app/composables/useMediaGallery.ts）
 * 职责：维护灯箱开关与起始下标，记录触发打开的缩略图元素及其父级媒体条，
 * 为灯箱共享元素缩放动画提供实时 `originRect(url)` 查询，并在灯箱关闭后将焦点无滚动归还至触发项。
 */
import { nextTick, reactive, watch } from 'vue';

/** 创建独立的媒体画廊灯箱状态对象，供帖子或聊天附件列表复用 */
export function useMediaGallery() {
  // opener 为点击触发按钮，strip 为包含全部 [data-media-url] 缩略图的父容器
  let opener: HTMLElement | null = null;
  let strip: HTMLElement | null = null;
  const gallery = reactive({
    open: false,
    startIndex: 0,
    /** 打开灯箱并记录触发节点与缩略图条容器，供后续关闭动效与焦点恢复使用 */
    show(index: number, event: MouseEvent) {
      opener = event.currentTarget as HTMLElement;
      strip = opener.parentElement;
      gallery.startIndex = index;
      gallery.open = true;
    },
    /** 根据媒体 URL 查找对应缩略图在视口中的实时包围盒，用于共享元素飞入/退回动画 */
    originRect(url: string) {
      const thumb = Array.from(strip?.querySelectorAll<HTMLElement>('[data-media-url]') ?? [])
        .find(el => el.dataset.mediaUrl === url);
      return thumb?.isConnected ? thumb.getBoundingClientRect() : null;
    }
  });
  // 灯箱关闭并完成 DOM 卸载后，将键盘焦点平稳归还给原缩略图按钮以保障无障碍体验
  watch(() => gallery.open, async open => {
    if (!open) {
      await nextTick();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    }
  });
  return gallery;
}
