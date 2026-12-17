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
const imgRef = ref<HTMLImageElement | null>(null);
const loaded = ref(false);
const errored = ref(false);
const hasBlurHash = ref(false);

function syncImageLoaded(): void {
  const img = imgRef.value;
  if (!img || !img.complete) return;
  if (img.naturalWidth > 0) {
    loaded.value = true;
    errored.value = false;
  } else {
    errored.value = true;
  }
}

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

onMounted(() => {
  void renderBlurHash();
  syncImageLoaded();
});

watch(
  () => props.blurhash,
  () => {
    void renderBlurHash();
  }
);

watch(
  () => props.src,
  async () => {
    loaded.value = false;
    errored.value = false;
    await nextTick();
    syncImageLoaded();
  }
);
</script>

<template>
  <div class="relative flex h-full w-full items-center justify-center overflow-hidden bg-muted/30">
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
      ref="imgRef"
      :src="src"
      :alt="alt"
      :class="[
        imgClass || 'h-full w-full object-cover',
        hasBlurHash
          ? 'relative z-10 motion-safe:transition-opacity motion-safe:duration-300 motion-reduce:transition-none'
          : '',
        hasBlurHash && !loaded && !errored ? 'opacity-0' : 'opacity-100'
      ]"
      @load="loaded = true"
      @error="errored = true"
    />
  </div>
</template>
