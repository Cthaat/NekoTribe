<!--
  B13 媒体 BlurHash 渐进预览图组件（B13MediaPreviewImage）：
  将服务端下发的 BlurHash 弦解码为 32x24 低分辨率 Canvas 占位图，在原图 `<img>` 加载完成前覆盖展示，
  加载成功后做平滑交叉淡入淡出（遵循 `motion-reduce` 减弱动效偏好）；BlurHash 非法或缺失时降级为直接渲染原图。
-->
<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import { decodeBlurHashRgba, isValidMediaBlurHash } from '@/utils/b13-media-multipart';

// 低分辨率 BlurHash 解码尺寸：保持轻量化像素计算同时满足拉伸模糊占位效果
const BLURHASH_WIDTH = 32;
const BLURHASH_HEIGHT = 24;

const props = defineProps<{
  src: string;
  alt: string;
  blurhash?: string | null;
  imgClass?: string;
}>();

const canvasRef = ref<HTMLCanvasElement | null>(null);
const loaded = ref(false);
const errored = ref(false);
const hasBlurHash = ref(false);

/**
 * 校验并解码当前 BlurHash 至离屏 RGBA 缓冲区，再等待 Canvas 挂载后绘制到画布。
 * 若 BlurHash 非法或解码失败，则关闭占位层直接展示原图。
 */
async function renderBlurHash(): Promise<void> {
  const hash = props.blurhash;
  if (!isValidMediaBlurHash(hash)) {
    hasBlurHash.value = false;
    return;
  }
  const pixels = decodeBlurHashRgba(hash, BLURHASH_WIDTH, BLURHASH_HEIGHT);
  if (!pixels) {
    hasBlurHash.value = false;
    return;
  }
  hasBlurHash.value = true;
  // 等待 v-if="hasBlurHash" 将 <canvas> 插入 DOM 后再获取 2D 上下文写入像素
  await nextTick();
  const canvas = canvasRef.value;
  const ctx = canvas?.getContext('2d');
  if (!canvas || !ctx) return;
  const imageData = ctx.createImageData(BLURHASH_WIDTH, BLURHASH_HEIGHT);
  imageData.data.set(pixels);
  ctx.putImageData(imageData, 0, 0);
}

onMounted(renderBlurHash);

// BlurHash 变更时重新解码占位画布
watch(
  () => props.blurhash,
  () => {
    renderBlurHash();
  }
);

// 图片地址变化时重置加载与失败标记，确保新图重新经历占位过渡
watch(
  () => props.src,
  () => {
    loaded.value = false;
    errored.value = false;
  }
);
</script>

<template>
  <div class="relative h-full w-full overflow-hidden bg-muted">
    <canvas
      v-if="hasBlurHash"
      ref="canvasRef"
      :width="BLURHASH_WIDTH"
      :height="BLURHASH_HEIGHT"
      aria-hidden="true"
      class="pointer-events-none absolute inset-0 h-full w-full scale-105 object-cover blur-[1px] motion-safe:transition-opacity motion-safe:duration-300 motion-reduce:transition-none"
      :class="loaded && !errored ? 'opacity-0' : 'opacity-100'"
    />
    <img
      :src="src"
      :alt="alt"
      :class="[
        imgClass || 'h-full w-full object-cover',
        hasBlurHash
          ? 'relative z-10 motion-safe:transition-opacity motion-safe:duration-300 motion-reduce:transition-none'
          : '',
        hasBlurHash && !loaded ? 'opacity-0' : 'opacity-100'
      ]"
      @load="loaded = true"
      @error="errored = true"
    />
  </div>
</template>
