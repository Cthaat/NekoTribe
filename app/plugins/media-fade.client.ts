/**
 * 客户端全局图片加载渐显插件。
 *
 * 职责与核心流程：
 * - 通过捕获阶段的全局 `load` 事件监听页面内任意 `<img>` 完成解码的时机，并为其施加 180ms 淡入动画；
 * - 使用 `WeakMap` 记录每个图片节点已渐显的 `currentSrc`，避免同一资源反复触发闪烁，同时不阻碍节点垃圾回收；
 * - 严格尊重用户系统的减少动态效果与减少透明效果无障碍偏好；
 * - 启动时扫描已有 `document.images` 补做渐显，并在 HMR 销毁时清理全局事件监听。
 */
export default defineNuxtPlugin(() => {
  // 记录每个 <img> 元素最近一次播放过渐显动画的解析地址，防止重复动画与内存泄漏
  const faded = new WeakMap<HTMLImageElement, string>();
  // 检测系统是否开启“减少动态效果”或“降低透明度”无障碍选项
  const reduced = matchMedia('(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce)');

  /**
   * 对已完成加载且尚未为当前源播放过动画的图片执行轻量不透明度过渡。
   */
  function fade(image: HTMLImageElement) {
    const src = image.currentSrc;
    // 排除空源、未加载完成、破图（naturalWidth === 0）、用户偏好减弱动画及同源已播放的情况
    if (!src || !image.complete || !image.naturalWidth || reduced.matches || faded.get(image) === src) return;
    faded.set(image, src);
    image.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
  }

  // 捕获目标为 HTMLImageElement 的 load 事件（load 不冒泡，必须使用 capture=true）
  function loaded(event: Event) {
    if (event.target instanceof HTMLImageElement) fade(event.target);
  }
  document.addEventListener('load', loaded, true);
  // 对插件挂载前已完成加载的首屏图片补执行检查
  for (const image of Array.from(document.images)) fade(image);
  // 开发期热模块替换时卸载旧监听，避免叠加多个重复处理器
  if (import.meta.hot) import.meta.hot.dispose(() => document.removeEventListener('load', loaded, true));
});
