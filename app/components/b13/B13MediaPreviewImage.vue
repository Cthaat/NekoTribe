<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import { decodeBlurHashRgba, isValidMediaBlurHash } from '@/utils/b13-media-multipart';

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
  await nextTick();
  const canvas = canvasRef.value;
  const ctx = canvas?.getContext('2d');
  if (!canvas || !ctx) return;
  const imageData = ctx.createImageData(BLURHASH_WIDTH, BLURHASH_HEIGHT);
  imageData.data.set(pixels);
  ctx.putImageData(imageData, 0, 0);
}

onMounted(renderBlurHash);

watch(
  () => props.blurhash,
  () => {
    renderBlurHash();
  }
);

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
