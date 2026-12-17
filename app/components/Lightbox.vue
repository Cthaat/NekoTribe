<!--
  全屏媒体灯箱组件（Lightbox）
  职责：基于 Reka UI Dialog 提供图片/视频全屏沉浸预览，支持缩略图坐标 FLIP 进出场动画、双击/滚轮/键盘缩放、放大平移、未放大阻尼下拉关闭、多图切换与 Liquid Glass 控制条。
  上游/下游：接收父组件传入的 items、startIndex、open 与可选 originRect（支持静态坐标或按 URL 动态解析回调），关闭时通过 update:open 双向同步。
  关键不变量：严格尊重系统 prefers-reduced-motion 偏好；媒体列表动态变更时优先锚定原 originalUrl；指针手势按缩放倍率在平移（pan）与下拉关闭（drag-to-dismiss）间互斥切换，且仅 pointerup 超过 90px 才触发关闭。
-->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import {
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  VisuallyHidden
} from 'reka-ui';
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-vue-next';
import LiquidGlassIconButton from '@/components/glass/LiquidGlassIconButton.vue';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import type { V2MediaVariants } from '@/types/v2';

/** 触发灯箱的源缩略图视口矩形，用于计算 FLIP 进出场动画位移与缩放比例 */
export interface LightboxOriginRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** 单个可预览媒体条目描述（图片或视频） */
interface MediaItem {
  type: 'image' | 'video';
  originalUrl: string;
  thumbnailUrl: string;
  altText?: string | null;
  description?: string | null;
  blurhash?: string | null;
  variants?: V2MediaVariants | null;
}

const props = defineProps<{
  items: MediaItem[];
  startIndex?: number;
  open: boolean;
  originRect?: LightboxOriginRect | null | ((url: string) => LightboxOriginRect | null);
}>();

const emit = defineEmits(['update:open']);
const { t } = useAppLocale();

// 当前预览索引、舞台容器引用与 FLIP 进出场动效状态
const currentIndex = ref(props.startIndex || 0);
const stageRef = ref<HTMLElement | null>(null);
const flipTransform = ref('');
const flipActive = ref(false);
const isClosing = ref(false);

// 图片缩放倍率（1x~2.5x）、放大平移偏移、未放大下拉位移及单指针手势追踪状态
const zoomScale = ref(1);
const panX = ref(0);
const panY = ref(0);
const dragY = ref(0);
const isDragging = ref(false);
const isPanning = ref(false);
let dragStartY = 0;
let dragStartX = 0;
let panStartX = 0;
let panStartY = 0;
let activePointerId: number | null = null;
let flipRaf: number | null = null;

// opening 标记控制首次媒体加载后仅触发一次入场 FLIP；closeTimer 负责退场动画结束后真正关闭 Dialog
let opening = props.open;
let closeTimer: ReturnType<typeof setTimeout> | undefined;

// 解析当前媒体对应的缩略图源坐标：若传入函数则按当前 URL 动态查询，否则仅在停留在初始索引时复用静态 originRect
function thumbnailRect() {
  if (typeof props.originRect === 'function') return props.originRect(props.items[currentIndex.value]?.originalUrl ?? '');
  return currentIndex.value === (props.startIndex ?? 0) ? props.originRect : null;
}

// 检测用户系统是否开启“减弱动态效果”，开启后跳过 FLIP 与弹簧过渡动画
function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// 复位缩放、平移、下拉关闭及指针捕获状态
function resetTransformState(): void {
  zoomScale.value = 1;
  panX.value = 0;
  panY.value = 0;
  dragY.value = 0;
  isDragging.value = false;
  isPanning.value = false;
  activePointerId = null;
}

// 计算从最终居中舞台位置反推回源缩略图矩形所需的 CSS translate3d + scale 变换（FLIP 的 Invert 步骤）
function computeFlipDelta(rect: LightboxOriginRect | null | undefined, el: HTMLElement | null): string {
  if (!rect || !el || rect.width <= 0 || rect.height <= 0) return '';
  const target = el.getBoundingClientRect();
  if (target.width <= 0 || target.height <= 0) return '';
  const originCenterX = rect.left + rect.width / 2;
  const originCenterY = rect.top + rect.height / 2;
  const targetCenterX = target.left + target.width / 2;
  const targetCenterY = target.top + target.height / 2;
  const dx = originCenterX - targetCenterX;
  const dy = originCenterY - targetCenterY;
  return `translate3d(${dx}px, ${dy}px, 0) scale(${rect.width / target.width}, ${rect.height / target.height})`;
}

// 媒体首帧就绪后执行入场 FLIP 动画：先无过渡定位到源缩略图，再经双 rAF 确保首帧提交后过渡归位至原尺寸
async function runOpenFlip(): Promise<void> {
  if (!opening || !props.open || isClosing.value) return;
  opening = false;
  if (prefersReducedMotion() || !props.originRect) {
    flipActive.value = false;
    flipTransform.value = '';
    return;
  }
  await nextTick();
  const initial = computeFlipDelta(thumbnailRect(), stageRef.value);
  if (!initial) {
    flipActive.value = false;
    flipTransform.value = '';
    return;
  }
  flipActive.value = false;
  flipTransform.value = initial;
  flipRaf = requestAnimationFrame(() => {
    flipRaf = requestAnimationFrame(() => {
      flipActive.value = true;
      flipTransform.value = 'translate3d(0px, 0px, 0) scale(1)';
    });
  });
}

// 清理尚未触发的关闭定时器与动画帧，防止快速开合或卸载时执行过期回调
function cancelFlipAnimation(): void {
  clearTimeout(closeTimer);
  if (flipRaf !== null) {
    cancelAnimationFrame(flipRaf);
    flipRaf = null;
  }
}

// 监听灯箱开关：每次打开时夹紧起始索引并允许执行一次入场 FLIP，关闭时清理残留动效变换
watch(
  () => props.open,
  isOpen => {
    cancelFlipAnimation();
    resetTransformState();
    isClosing.value = false;
    opening = isOpen;
    if (isOpen) {
      currentIndex.value = Math.max(0, Math.min(props.startIndex || 0, Math.max(0, props.items.length - 1)));
    } else {
      flipActive.value = false;
      flipTransform.value = '';
    }
  }
);

// 外部 items 列表在打开期间更新时，按原 URL 重新锚定当前索引；列表清空则自动关闭灯箱
watch(() => props.items, (items, previous) => {
  if (!props.open) return;
  if (!items.length) return emit('update:open', false);
  const index = items.findIndex(item => item.originalUrl === previous[currentIndex.value]?.originalUrl);
  currentIndex.value = index >= 0 ? index : Math.min(currentIndex.value, items.length - 1);
});
// 切换当前展示的媒体项时复位缩放与平移状态，避免旧图的变换影响新图
watch(() => props.items[currentIndex.value]?.originalUrl, () => {
  resetTransformState();
  flipActive.value = false;
  flipTransform.value = '';
});

onBeforeUnmount(() => {
  cancelFlipAnimation();
});

const currentItem = computed(() => props.items[currentIndex.value]);
const b13MediaEnabled = computed(
  () => useRuntimeConfig().public?.b13MediaMultipartEnabled === true
);
// 当 B13 多规格媒体开关开启且存在原图变体时优先使用 variants.original，否则回退 originalUrl
const currentOriginalUrl = computed(() => {
  const item = currentItem.value;
  if (!item) return '';
  if (b13MediaEnabled.value && item.variants?.original) {
    return item.variants.original;
  }
  return item.originalUrl;
});
const hasMultiple = computed(() => props.items.length > 1);
const isImage = computed(() => currentItem.value?.type === 'image');

// 遮罩背景透明度：关闭时淡出为 0，未放大下拉拖拽时随下拉距离线性衰减（最低 0.24）
const backdropOpacity = computed(() => {
  if (isClosing.value) return 0;
  const dragRatio = Math.min(Math.abs(dragY.value) / 360, 1);
  return Math.max(0.24, 0.92 * (1 - dragRatio * 0.72));
});

// 合成媒体容器的实时 transform 与过渡策略：FLIP 阶段优先应用 FLIP 变换，手势拖拽中关闭过渡以保证跟手
const mediaSurfaceStyle = computed(() => {
  if (flipTransform.value && (isClosing.value || (!isDragging.value && zoomScale.value === 1))) {
    return {
      transform: flipTransform.value,
      transition: flipActive.value && !prefersReducedMotion()
        ? 'transform 260ms var(--ease-spring-snappy)'
        : 'none'
    };
  }
  const dragScale = zoomScale.value === 1 && dragY.value !== 0
    ? Math.max(0.84, 1 - Math.abs(dragY.value) / 900)
    : 1;
  const translateX = zoomScale.value > 1 ? panX.value : 0;
  const translateY = zoomScale.value > 1 ? panY.value : dragY.value;
  const combinedScale = zoomScale.value * dragScale;
  return {
    transform: `translate3d(${translateX}px, ${translateY}px, 0) scale(${combinedScale})`,
    transition: isDragging.value || isPanning.value || prefersReducedMotion()
      ? 'none'
      : 'transform 320ms var(--ease-spring-bouncy)'
  };
});

// 关闭灯箱：若存在源缩略图坐标且允许动效，则先执行 260ms 退场 FLIP 动画再派发 update:open(false)
function closeLightbox(): void {
  if (isClosing.value) return;
  if (!prefersReducedMotion() && props.originRect) {
    cancelFlipAnimation();
    const targetDelta = computeFlipDelta(thumbnailRect(), stageRef.value);
    if (targetDelta) {
      isClosing.value = true;
      flipActive.value = true;
      flipTransform.value = targetDelta;
      closeTimer = setTimeout(() => {
        isClosing.value = false;
        emit('update:open', false);
      }, 260);
      return;
    }
  }
  emit('update:open', false);
}

// 循环切换至下一张媒体
function next(): void {
  if (!hasMultiple.value || isClosing.value) return;
  currentIndex.value = (currentIndex.value + 1) % props.items.length;
}

// 循环切换至上一张媒体
function prev(): void {
  if (!hasMultiple.value || isClosing.value) return;
  currentIndex.value = (currentIndex.value - 1 + props.items.length) % props.items.length;
}

// 设置图片缩放倍率（限制在 1x ~ 2.5x）；恢复 1x 时同步归零平移偏移
function setZoom(nextScale: number): void {
  if (!isImage.value || isClosing.value) return;
  const clamped = Math.max(1, Math.min(2.5, Number(nextScale.toFixed(2))));
  zoomScale.value = clamped;
  dragY.value = 0;
  if (clamped === 1) {
    panX.value = 0;
    panY.value = 0;
  }
}

// 双击图片在 1x 原比例与 2x 放大之间快速切换
function toggleDoubleZoom(): void {
  if (!isImage.value) return;
  setZoom(zoomScale.value > 1.05 ? 1 : 2);
}

// 滚轮缩放：仅在按住 Ctrl/Meta（触控板捏合）或图片已处于放大态时拦截滚轮并按 0.25 步进缩放
function onWheel(event: WheelEvent): void {
  if (!props.open || !isImage.value) return;
  if (!event.ctrlKey && !event.metaKey && zoomScale.value === 1) return;
  event.preventDefault();
  const step = event.deltaY < 0 ? 0.25 : -0.25;
  setZoom(zoomScale.value + step);
}

// 指针按下：中止残余 FLIP 并捕获主指针；放大态进入自由平移，原比例态进入下拉关闭手势
function onPointerDown(event: PointerEvent): void {
  if (!isImage.value || !event.isPrimary || isClosing.value || event.button !== 0) return;
  cancelFlipAnimation();
  flipTransform.value = '';
  flipActive.value = false;
  activePointerId = event.pointerId;
  dragStartX = event.clientX;
  dragStartY = event.clientY;
  panStartX = panX.value;
  panStartY = panY.value;
  (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
  if (zoomScale.value > 1.02) {
    isPanning.value = true;
  } else {
    isDragging.value = true;
  }
}

// 指针移动：平移模式实时更新 panX/panY；下拉模式仅在偏纵向拖动时启用非对称橡皮筋阻尼位移
function onPointerMove(event: PointerEvent): void {
  if (activePointerId !== event.pointerId) return;
  if (isPanning.value) {
    panX.value = panStartX + (event.clientX - dragStartX);
    panY.value = panStartY + (event.clientY - dragStartY);
    return;
  }
  if (isDragging.value) {
    const dy = event.clientY - dragStartY;
    const dx = event.clientX - dragStartX;
    if (Math.abs(dy) >= Math.abs(dx) * 0.8 || Math.abs(dragY.value) > 4) {
      dragY.value = Math.max(0, dy) / (1 + Math.abs(dy) / 560);
    }
  }
}

// 指针抬起/取消：释放指针捕获；仅在正常 pointerup 且下拉阻尼位移超过 90px 时关闭灯箱，否则弹性回弹归零
function onPointerUp(event: PointerEvent): void {
  if (activePointerId !== event.pointerId) return;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
  activePointerId = null;
  if (isPanning.value) {
    isPanning.value = false;
    return;
  }
  if (isDragging.value) {
    const dy = dragY.value;
    isDragging.value = false;
    if (event.type === 'pointerup' && dy > 90) {
      closeLightbox();
      return;
    }
    dragY.value = 0;
  }
}

// 键盘快捷键：左右键切图，+/- 缩放，0 复原，Escape 关闭灯箱
function onKeydown(e: KeyboardEvent): void {
  if (!props.open || isClosing.value) return;
  if (e.key === 'ArrowRight') {
    e.preventDefault();
    next();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    prev();
  } else if (e.key === '+' || e.key === '=') {
    e.preventDefault();
    setZoom(zoomScale.value + 0.5);
  } else if (e.key === '-') {
    e.preventDefault();
    setZoom(zoomScale.value - 0.5);
  } else if (e.key === '0') {
    e.preventDefault();
    setZoom(1);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeLightbox();
  }
}
</script>

<template>
  <DialogRoot
    :open="props.open"
    @update:open="value => { if (!value) closeLightbox(); else emit('update:open', true); }"
  >
    <DialogPortal>
      <DialogOverlay
        class="lightbox-overlay fixed inset-0 z-50 backdrop-blur-md transition-opacity duration-200"
        :style="{ backgroundColor: `rgba(6, 9, 14, ${backdropOpacity})` }"
      />
      <DialogContent
        class="lightbox-content fixed inset-0 z-50 flex items-center justify-center p-4 outline-none"
        @keydown="onKeydown"
        @click.self="closeLightbox"
      >
        <VisuallyHidden>
          <DialogTitle>{{ t('media.lightboxAlt') }}</DialogTitle>
          <DialogDescription>{{ currentItem?.description || currentItem?.altText || t('media.lightboxAlt') }}</DialogDescription>
        </VisuallyHidden>

        <!-- Liquid Glass top chrome bar -->
        <div
          class="pointer-events-none absolute inset-x-0 top-0 z-20 flex h-16 items-center justify-between px-4 sm:px-6"
        >
          <div class="pointer-events-auto flex items-center gap-2">
            <LiquidGlassSurface
              v-if="hasMultiple"
              preset="pill"
              class="rounded-full !bg-black/50 px-3.5 py-1.5 text-xs font-medium tabular-nums text-white"
            >
              <span class="relative z-10">{{ currentIndex + 1 }} / {{ items.length }}</span>
            </LiquidGlassSurface>
          </div>

          <div class="pointer-events-auto flex items-center gap-1.5">
            <template v-if="isImage">
              <LiquidGlassIconButton
                class="!bg-black/50 !text-white hover:!text-white"
                :aria-label="t('lightbox.zoomOut')"
                :title="t('lightbox.zoomOut')"
                :disabled="zoomScale <= 1"
                @click="setZoom(zoomScale - 0.5)"
              >
                <ZoomOut class="size-4" />
              </LiquidGlassIconButton>
              <LiquidGlassIconButton
                class="!bg-black/50 !text-white hover:!text-white"
                :aria-label="t('lightbox.zoomIn')"
                :title="t('lightbox.zoomIn')"
                :disabled="zoomScale >= 2.5"
                @click="setZoom(zoomScale + 0.5)"
              >
                <ZoomIn class="size-4" />
              </LiquidGlassIconButton>
              <LiquidGlassIconButton
                v-if="zoomScale > 1.05"
                class="!bg-black/50 !text-white hover:!text-white"
                :aria-label="t('lightbox.resetZoom')"
                :title="t('lightbox.resetZoom')"
                @click="setZoom(1)"
              >
                <RotateCcw class="size-4" />
              </LiquidGlassIconButton>
            </template>

            <LiquidGlassSurface
              v-if="currentOriginalUrl"
              as="a"
              preset="button"
              interactive
              :href="currentOriginalUrl"
              target="_blank"
              rel="noreferrer noopener"
              class="inline-flex size-9 items-center justify-center rounded-full !bg-black/50 text-white hover:text-white"
              :aria-label="t('lightbox.openOriginal')"
              :title="t('lightbox.openOriginal')"
            >
              <span class="relative z-10 inline-flex items-center justify-center">
                <ExternalLink class="size-4" />
              </span>
            </LiquidGlassSurface>

            <LiquidGlassIconButton
              class="!bg-black/50 !text-white hover:!text-white"
              :aria-label="t('common.close')"
              :title="t('common.close')"
              @click="closeLightbox"
            >
              <X class="size-4" />
            </LiquidGlassIconButton>
          </div>
        </div>

        <!-- Media canvas -->
        <div
          class="relative flex h-full w-full items-center justify-center select-none"
          @click.self="closeLightbox"
        >
          <div ref="stageRef" class="flex items-center justify-center">
          <div
            class="relative flex max-h-[86vh] max-w-[92vw] touch-none items-center justify-center will-change-transform"
            :class="zoomScale > 1 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'"
            :style="mediaSurfaceStyle"
            @dblclick.stop="toggleDoubleZoom"
            @wheel="onWheel"
            @pointerdown="onPointerDown"
            @pointermove="onPointerMove"
            @pointerup="onPointerUp"
            @pointercancel="onPointerUp"
            @lostpointercapture="onPointerUp"
          >
            <Transition name="lightbox-fade" mode="out-in">
              <template v-if="currentItem">
                <img
                  v-if="currentItem.type === 'image'"
                  :key="`image-${currentOriginalUrl}`"
                  @load="runOpenFlip"
                  :src="currentOriginalUrl"
                  draggable="false"
                  class="block max-h-[86vh] max-w-[92vw] rounded-[18px] object-contain shadow-2xl select-none"
                  :alt="currentItem.altText || t('media.lightboxAlt')"
                />
                <video
                  v-else-if="currentItem.type === 'video'"
                  :key="`video-${currentOriginalUrl}`"
                  :src="currentOriginalUrl"
                  class="block max-h-[86vh] max-w-[92vw] rounded-[18px] object-contain shadow-2xl"
                  @loadedmetadata="runOpenFlip"
                  controls
                  autoplay
                  loop
                />
              </template>
            </Transition>
          </div>

          </div>

          <!-- Caption -->
          <Transition name="lightbox-fade">
            <div
              v-if="currentItem?.description || currentItem?.altText"
              class="pointer-events-none absolute inset-x-4 mx-auto max-w-2xl rounded-2xl bg-black/55 px-4 py-2.5 text-center text-sm text-white/95 ring-1 ring-white/15 backdrop-blur-xl"
              :class="hasMultiple ? 'bottom-16' : 'bottom-6'"
            >
              {{ currentItem.description || currentItem.altText }}
            </div>
          </Transition>

          <!-- Prev/Next glass buttons -->
          <template v-if="hasMultiple">
            <LiquidGlassIconButton
              class="!absolute left-3 top-1/2 z-20 !size-11 -translate-y-1/2 !bg-black/50 !text-white shadow-lg hover:!text-white md:left-6"
              :aria-label="t('common.previousMedia')"
              @click.stop="prev"
            >
              <ChevronLeft class="h-5 w-5" />
            </LiquidGlassIconButton>
            <LiquidGlassIconButton
              class="!absolute right-3 top-1/2 z-20 !size-11 -translate-y-1/2 !bg-black/50 !text-white shadow-lg hover:!text-white md:right-6"
              :aria-label="t('common.nextMedia')"
              @click.stop="next"
            >
              <ChevronRight class="h-5 w-5" />
            </LiquidGlassIconButton>
          </template>

          <!-- Liquid Glass thumbnail strip -->
          <div
            v-if="hasMultiple"
            class="absolute inset-x-0 bottom-3 z-20 flex justify-center"
          >
            <LiquidGlassSurface
              preset="pill"
              class="rounded-full !bg-black/50 px-2.5 py-2"
            >
              <div class="relative z-10 flex items-center gap-1.5">
                <button
                  v-for="(item, idx) in items.slice(0, 8)"
                  :key="`thumb-${idx}`"
                  type="button"
                  class="h-2 rounded-full bg-white/40 transition-all hover:bg-white/75"
                  :class="idx === currentIndex ? 'w-6 bg-white' : 'w-2'"
                  :aria-label="t('common.viewMedia', { index: idx + 1 })"
                  :aria-pressed="currentIndex === idx"
                  @click.stop="currentIndex = idx"
                />
                <span
                  v-if="items.length > 8"
                  class="self-center px-1 text-[10px] font-medium text-white/75"
                >
                  +{{ items.length - 8 }}
                </span>
              </div>
            </LiquidGlassSurface>
          </div>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<style scoped>
/* 切换媒体项与说明文案时的淡入淡出过渡 */
.lightbox-fade-enter-active,
.lightbox-fade-leave-active {
  transition: opacity 0.16s ease;
}
.lightbox-fade-enter-from,
.lightbox-fade-leave-to {
  opacity: 0;
}
</style>
