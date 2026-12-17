<!--
  骨架屏与真实内容交叉淡入切换容器（SkeletonSwap）：
  - 包裹条件切换的骨架屏和正文节点，统一套用 `.skeleton-swap` 定位约束与 `skeleton-crossfade` 过渡类名，消除加载完成瞬间的跳变感。
-->
<template>
  <div class="skeleton-swap">
    <Transition name="skeleton-crossfade"><slot /></Transition>
  </div>
</template>
