<!--
  文件职责：群组头像圆形裁剪弹窗组件，提供指针拖拽平移、滚轮/滑块/按钮缩放、边缘防露白钳制与 512x512 JPEG 离屏画布导出。
  核心流程：加载源图读取原始宽高 -> 计算最小铺满裁剪框的基础缩放比 -> 响应拖拽与缩放并实时钳制偏移边界 -> 点击确认时将视口裁剪框反算为原图坐标并用 Canvas 导出 File。
  上下游交互：被 CreateGroupModal 等群组编辑表单调用；接收本地预览 sourceUrl，确认后向上派发 apply(File) 由父级上传并负责撤销源图 ObjectURL。
-->
<script setup lang="ts">
import {
  computed,
  ref,
  watch,
  type CSSProperties
} from 'vue';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Slider } from '@/components/ui/slider';
import {
  Crop,
  Loader2,
  Minus,
  Plus,
  RotateCcw,
  X
} from 'lucide-vue-next';

/** 组件入参：弹窗开关、待裁剪图片本地 URL、原始文件名（用于生成导出文件名）及替代文本 */
const props = defineProps<{
  open: boolean;
  sourceUrl: string | null;
  fileName?: string;
  alt?: string;
}>();

/** 组件事件：同步弹窗开关状态、回传裁剪生成的 JPEG File 对象 */
const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'apply', file: File): void;
}>();

const { t } = useAppLocale();

/** 导出画布边长（512x512px）、视口容器未渲染时的兜底边长、圆形遮罩四边内距及缩放上下限 */
const CROP_OUTPUT_SIZE = 512;
const DEFAULT_CROP_FRAME_SIZE = 288;
const CROP_MASK_INSET = 24;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3;

const cropFrameRef = ref<HTMLDivElement | null>(null);
const cropImageRef = ref<HTMLImageElement | null>(null);
const imageLoaded = ref(false);
const imageNaturalWidth = ref(0);
const imageNaturalHeight = ref(0);
const cropZoom = ref(1);
const cropOffset = ref({ x: 0, y: 0 });
const isDragging = ref(false);

/** 单次拖拽会话起始指针坐标与起始图像偏移快照 */
let dragStartX = 0;
let dragStartY = 0;
let dragStartOffsetX = 0;
let dragStartOffsetY = 0;

/** 根据当前显示倍率与居中偏移计算图片元素的内联宽高和 CSS 位移 */
const cropImageStyle = computed<CSSProperties>(() => {
  if (!imageLoaded.value) return {};

  const scale = getDisplayScale();
  return {
    width: `${imageNaturalWidth.value * scale}px`,
    height: `${imageNaturalHeight.value * scale}px`,
    transform: `translate(calc(-50% + ${cropOffset.value.x}px), calc(-50% + ${cropOffset.value.y}px))`
  };
});

/** 适配 Shadcn Slider 数组 v-model 协议的缩放读写计算属性 */
const zoomValue = computed<number[]>({
  get: () => [cropZoom.value],
  set: value => {
    setZoom(value?.[0] ?? cropZoom.value);
  }
});

const zoomPercent = computed(
  () => `${Math.round(cropZoom.value * 100)}%`
);

const cropMaskStyle = computed<CSSProperties>(() => ({
  inset: `${CROP_MASK_INSET}px`
}));

function updateOpen(value: boolean): void {
  emit('update:open', value);
}

/** 弹窗关闭时重置源图尺寸、缩放与平移状态，避免残留到下一次裁剪 */
function resetCropState(): void {
  imageLoaded.value = false;
  imageNaturalWidth.value = 0;
  imageNaturalHeight.value = 0;
  cropZoom.value = 1;
  cropOffset.value = { x: 0, y: 0 };
  isDragging.value = false;
}

/** 计算当前渲染容器内有效圆形裁剪框的像素直径 */
function getCropBoxSize(): number {
  const frameSize =
    cropFrameRef.value?.clientWidth ?? DEFAULT_CROP_FRAME_SIZE;
  return Math.max(1, frameSize - CROP_MASK_INSET * 2);
}

/** 计算裁剪框相对外层正方形画框的边距 */
function getCropBoxInset(): number {
  const frameSize =
    cropFrameRef.value?.clientWidth ?? DEFAULT_CROP_FRAME_SIZE;
  return Math.max(0, (frameSize - getCropBoxSize()) / 2);
}

/** 计算外层正方形裁剪画框的中心坐标（宽高等长） */
function getCropFrameCenter(): number {
  return (
    (cropFrameRef.value?.clientWidth ?? DEFAULT_CROP_FRAME_SIZE) /
    2
  );
}

/**
 * 计算图片恰好覆盖整个裁剪框（短边贴合裁剪框，无白边）的基础缩放比例（对应 zoom = 1）。
 */
function getBaseScale(): number {
  if (
    !imageNaturalWidth.value ||
    !imageNaturalHeight.value
  ) {
    return 1;
  }

  const cropBoxSize = getCropBoxSize();
  return Math.max(
    cropBoxSize / imageNaturalWidth.value,
    cropBoxSize / imageNaturalHeight.value
  );
}

/** 当前有效显示缩放比 = 基础铺满比例 * 用户缩放倍率 */
function getDisplayScale(): number {
  return getBaseScale() * cropZoom.value;
}

/** 将数值限制在 [min, max] 闭区间内 */
function clamp(
  value: number,
  min: number,
  max: number
): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * 钳制图片平移偏移量，确保缩放或拖拽后图片四条边界始终包裹住圆形裁剪框不露出底色。
 */
function clampCropOffset(
  nextOffset = cropOffset.value
): { x: number; y: number } {
  const cropBoxSize = getCropBoxSize();
  const scale = getDisplayScale();
  const displayWidth = imageNaturalWidth.value * scale;
  const displayHeight = imageNaturalHeight.value * scale;
  const maxX = Math.max(0, (displayWidth - cropBoxSize) / 2);
  const maxY = Math.max(
    0,
    (displayHeight - cropBoxSize) / 2
  );
  const clampedOffset = {
    x: clamp(nextOffset.x, -maxX, maxX),
    y: clamp(nextOffset.y, -maxY, maxY)
  };
  cropOffset.value = clampedOffset;
  return clampedOffset;
}

/** 源图解码完成后记录自然尺寸并复位缩放与偏移，下一动画帧执行首次边界钳制 */
function handleImageLoad(event: Event): void {
  const image = event.target as HTMLImageElement;
  imageNaturalWidth.value = image.naturalWidth;
  imageNaturalHeight.value = image.naturalHeight;
  imageLoaded.value = true;
  cropZoom.value = 1;
  cropOffset.value = { x: 0, y: 0 };
  requestAnimationFrame(() => clampCropOffset());
}

/** 源图加载失败时提示上传失败并自动关闭裁剪弹窗 */
function handleImageError(): void {
  toast.error(t('avatar.feedback.uploadFailed'));
  updateOpen(false);
}

/** 按下指针开始拖拽并启用 pointerCapture，保证光标移出裁剪框外仍持续响应移动 */
function startDrag(event: PointerEvent): void {
  if (!imageLoaded.value) return;
  isDragging.value = true;
  dragStartX = event.clientX;
  dragStartY = event.clientY;
  dragStartOffsetX = cropOffset.value.x;
  dragStartOffsetY = cropOffset.value.y;
  (event.currentTarget as HTMLElement).setPointerCapture(
    event.pointerId
  );
  event.preventDefault();
}

/** 指针移动时基于起始偏移叠加位移并实时执行边界钳制 */
function dragCrop(event: PointerEvent): void {
  if (!isDragging.value) return;
  clampCropOffset({
    x: dragStartOffsetX + event.clientX - dragStartX,
    y: dragStartOffsetY + event.clientY - dragStartY
  });
}

/** 结束拖拽并安全释放指针捕获 */
function stopDrag(event: PointerEvent): void {
  if (!isDragging.value) return;
  isDragging.value = false;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) {
    target.releasePointerCapture(event.pointerId);
  }
}

/** 更新缩放倍率（限制于 MIN_ZOOM..MAX_ZOOM）并立即重新钳制偏移以防缩小后露边 */
function setZoom(value: number): void {
  cropZoom.value = clamp(value, MIN_ZOOM, MAX_ZOOM);
  clampCropOffset();
}

/** 点击 +/- 按钮按 0.12 步长缩放 */
function stepZoom(direction: -1 | 1): void {
  setZoom(cropZoom.value + direction * 0.12);
}

/** 一键还原至初始 100% 居中状态 */
function resetCropTransform(): void {
  if (!imageLoaded.value) return;
  cropZoom.value = MIN_ZOOM;
  cropOffset.value = { x: 0, y: 0 };
  requestAnimationFrame(() => clampCropOffset());
}

/** 响应滚轮缩放：向上滚动放大，向下滚动缩小，单次步长 0.08 */
function handleWheelZoom(event: WheelEvent): void {
  if (!imageLoaded.value) return;
  const delta = event.deltaY < 0 ? 0.08 : -0.08;
  setZoom(cropZoom.value + delta);
}

/**
 * 将当前视口内的圆形裁剪区域映射回原图像素坐标，绘制至 512x512 离屏 Canvas 并编码为 JPEG Blob。
 */
function createCroppedAvatarBlob(): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const image = cropImageRef.value;
    if (!image || !imageLoaded.value) {
      reject(new Error('Image is not ready.'));
      return;
    }

    const cropFrameCenter = getCropFrameCenter();
    const cropBoxSize = getCropBoxSize();
    const cropBoxInset = getCropBoxInset();
    const scale = getDisplayScale();
    const displayWidth = imageNaturalWidth.value * scale;
    const displayHeight = imageNaturalHeight.value * scale;
    // 计算缩放平移后图像在画框坐标系中的左上角位置
    const imageLeft =
      cropFrameCenter + cropOffset.value.x - displayWidth / 2;
    const imageTop =
      cropFrameCenter + cropOffset.value.y - displayHeight / 2;
    // 将视口裁剪框尺寸与偏移除以显示倍率反算至原图坐标系，并钳制在原图边界内防浮点越界
    const sourceSize = cropBoxSize / scale;
    const sourceX = clamp(
      (cropBoxInset - imageLeft) / scale,
      0,
      Math.max(0, imageNaturalWidth.value - sourceSize)
    );
    const sourceY = clamp(
      (cropBoxInset - imageTop) / scale,
      0,
      Math.max(0, imageNaturalHeight.value - sourceSize)
    );

    const canvas = document.createElement('canvas');
    canvas.width = CROP_OUTPUT_SIZE;
    canvas.height = CROP_OUTPUT_SIZE;
    const context = canvas.getContext('2d');

    if (!context) {
      reject(new Error('Canvas is not available.'));
      return;
    }

    context.drawImage(
      image,
      sourceX,
      sourceY,
      sourceSize,
      sourceSize,
      0,
      0,
      CROP_OUTPUT_SIZE,
      CROP_OUTPUT_SIZE
    );

    canvas.toBlob(
      blob => {
        if (blob) {
          resolve(blob);
          return;
        }
        reject(new Error('Failed to crop avatar.'));
      },
      'image/jpeg',
      0.92
    );
  });
}

/** 将导出的 JPEG Blob 封装为带 `-cropped.jpg` 后缀的 File 对象 */
function buildCroppedFile(blob: Blob): File {
  const rawName =
    props.fileName?.replace(/\.[^.]+$/, '') || 'avatar';
  return new File([blob], `${rawName}-cropped.jpg`, {
    type: 'image/jpeg'
  });
}

/** 执行离屏裁剪并向上游派发成品 File，失败时通过 toast 反馈 */
async function applyCrop(): Promise<void> {
  try {
    const blob = await createCroppedAvatarBlob();
    emit('apply', buildCroppedFile(blob));
  } catch (error) {
    toast.error(t('avatar.feedback.uploadFailed'));
  }
}

// 弹窗关闭时清理全部内部裁剪变换状态
watch(
  () => props.open,
  open => {
    if (!open) resetCropState();
  }
);
</script>

<template>
  <Dialog :open="open" @update:open="updateOpen">
    <DialogContent
      class="overflow-hidden rounded-xl border-border/60 p-0 sm:max-w-xl"
    >
      <DialogHeader
        class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
      >
        <DialogTitle
          class="flex items-center gap-2 text-base font-semibold tracking-tight"
        >
          <span
            class="flex h-7 w-7 items-center justify-center rounded-md bg-primary/10 text-primary"
          >
            <Crop class="h-4 w-4" />
          </span>
          {{ t('avatar.crop.title') }}
        </DialogTitle>
      </DialogHeader>

      <div class="grid gap-4 px-5 py-4">
        <!-- 正方形拖拽与滚轮缩放画布容器，内部叠加半透明圆形裁剪遮罩 -->
        <div
          ref="cropFrameRef"
          class="relative mx-auto aspect-square w-full max-w-80 touch-none select-none overflow-hidden rounded-xl border border-border/60 bg-muted/40 shadow-inner"
          :class="
            imageLoaded
              ? isDragging
                ? 'cursor-grabbing'
                : 'cursor-grab'
              : 'cursor-default'
          "
          @pointerdown="startDrag"
          @pointermove="dragCrop"
          @pointerup="stopDrag"
          @pointercancel="stopDrag"
          @lostpointercapture="isDragging = false"
          @wheel.prevent="handleWheelZoom"
        >
          <img
            v-if="sourceUrl"
            ref="cropImageRef"
            :src="sourceUrl"
            :alt="alt || t('groups.manage.fields.avatar')"
            class="absolute left-1/2 top-1/2 max-w-none select-none"
            :style="cropImageStyle"
            draggable="false"
            @load="handleImageLoad"
            @error="handleImageError"
          />
          <div
            v-if="!imageLoaded"
            class="absolute inset-0 flex items-center justify-center"
          >
            <Loader2
              class="h-5 w-5 animate-spin text-muted-foreground"
            />
          </div>
          <div
            class="pointer-events-none absolute rounded-full border-2 border-background/95 shadow-[0_0_0_999px_rgba(0,0,0,0.42)]"
            :style="cropMaskStyle"
          />
          <div
            class="pointer-events-none absolute inset-0 ring-1 ring-inset ring-border/70"
          />
        </div>

        <!-- 缩放滑块、步进按钮与一键复位控制区 -->
        <div
          class="grid gap-3 rounded-xl border border-border/60 bg-muted/20 p-3"
        >
          <div class="flex items-center justify-between gap-3">
            <Label
              for="group-avatar-crop-zoom"
              class="text-xs font-medium"
            >
              {{ t('avatar.crop.zoom') }}
            </Label>
            <span
              class="rounded-full border border-border/60 bg-background/80 px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground"
            >
              {{ zoomPercent }}
            </span>
          </div>
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
              :disabled="!imageLoaded"
              @click.stop="stepZoom(-1)"
            >
              <Minus class="h-3.5 w-3.5" />
              <span class="sr-only">{{
                t('avatar.crop.zoomOut')
              }}</span>
            </button>
            <Slider
              id="group-avatar-crop-zoom"
              v-model="zoomValue"
              class="flex-1"
              :min="MIN_ZOOM"
              :max="MAX_ZOOM"
              :step="0.01"
              :disabled="!imageLoaded"
              :aria-label="t('avatar.crop.zoom')"
            />
            <button
              type="button"
              class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
              :disabled="!imageLoaded"
              @click.stop="stepZoom(1)"
            >
              <Plus class="h-3.5 w-3.5" />
              <span class="sr-only">{{
                t('avatar.crop.zoomIn')
              }}</span>
            </button>
          </div>
          <div class="flex justify-end">
            <button
              type="button"
              class="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
              :disabled="!imageLoaded"
              @click="resetCropTransform"
            >
              <RotateCcw class="h-3 w-3" />
              {{ t('avatar.crop.reset') }}
            </button>
          </div>
        </div>
      </div>

      <DialogFooter
        class="flex flex-col-reverse gap-2 border-t border-border/60 bg-background/60 px-5 py-3 backdrop-blur sm:flex-row sm:justify-end"
      >
        <Button
          type="button"
          variant="outline"
          class="h-9 rounded-md shadow-xs"
          @click="updateOpen(false)"
        >
          <X class="h-3.5 w-3.5" />
          {{ t('common.cancel') }}
        </Button>
        <Button
          type="button"
          class="h-9 rounded-md shadow-xs"
          :disabled="!imageLoaded"
          @click="applyCrop"
        >
          <Crop class="h-3.5 w-3.5" />
          {{ t('avatar.crop.apply') }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
