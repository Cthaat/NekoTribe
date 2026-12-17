<!--
  帖子卡片骨架屏组件：在时间线或搜索结果首次加载期间占位渲染。
  结构与 TweetCard 的 Bento 卡片布局（头像、作者信息行、两行正文及底部互动栏）对齐，减少数据返回时的布局抖动。
-->
<script setup lang="ts">
import { Skeleton } from '@/components/ui/skeleton';
</script>

<template>
  <div
    class="bento-card px-4 pt-4 pb-3"
  >
    <div class="flex items-start gap-3">
      <!-- 作者头像占位 -->
      <Skeleton class="size-10 shrink-0 rounded-full" />
      <div class="min-w-0 flex-1 space-y-2.5">
        <!-- 作者昵称与时间戳占位 -->
        <div class="flex items-center gap-2">
          <Skeleton class="h-3.5 w-24 rounded-md" />
          <Skeleton class="h-3 w-16 rounded-md" />
        </div>
        <!-- 帖子正文两行占位 -->
        <div class="space-y-2">
          <Skeleton class="h-3.5 w-full rounded-md" />
          <Skeleton class="h-3.5 w-4/5 rounded-md" />
        </div>
        <!-- 底部回复/转发/点赞/收藏操作栏占位 -->
        <div class="flex items-center gap-5 pt-1">
          <Skeleton class="h-3.5 w-9 rounded-full" />
          <Skeleton class="h-3.5 w-9 rounded-full" />
          <Skeleton class="h-3.5 w-9 rounded-full" />
          <Skeleton class="ml-auto h-3.5 w-6 rounded-full" />
        </div>
      </div>
    </div>
  </div>
</template>
