<!--
  头像选择、圆形交互裁剪与上传组件：
  点击头像触发 5MB 内图片选择并打开裁剪弹窗，支持指针拖拽平移、滑块/滚轮/按钮缩放与复位；
  确认后通过离屏 Canvas 导出 512x512 JPEG，先以临时 ObjectURL 乐观预览，
  再调用 v2UpdateAvatar 上传、同步 preferenceStore、向父组件触发 update:avatar 并刷新页面。
-->
<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  ref,
  watch,
  type CSSProperties,
  type PropType
} from 'vue';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import UserAvatar from '@/components/UserAvatar.vue';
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
  Camera,
  Crop,
  Loader2,
  Minus,
  Plus,
  RotateCcw,
  X
} from 'lucide-vue-next';
import { v2UpdateAvatar } from '@/services';
import { usePreferenceStore } from '~/stores/user';

const { t } = useAppLocale();

const props = defineProps({
  user: {
    type: Object as PropType<{
      name: string;
      avatar: string;
    }>,
    required: true
  }
});

const emit = defineEmits<{
  (event: 'update:avatar', value: string): void;
}>();

// 裁剪导出与画布几何常量：最终输出 512px 正方形，裁剪圆遮罩四周内缩 24px，缩放范围 1x~3x
const CROP_OUTPUT_SIZE = 512;
const DEFAULT_CROP_FRAME_SIZE = 288;
const CROP_MASK_INSET = 24;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3;

// DOM 引用、本地 ObjectURL、图片原始尺寸及交互变换状态
const fileInputRef = ref<HTMLInputElement | null>(null);
const cropFrameRef = ref<HTMLDivElement | null>(null);
const cropImageRef = ref<HTMLImageElement | null>(null);
const isUploading = ref(false);
const previewUrl = ref<string | null>(null);
const sourceImageUrl = ref<string | null>(null);
const selectedFileName = ref('avatar.jpg');
const cropDialogOpen = ref(false);
const imageLoaded = ref(false);
const imageNaturalWidth = ref(0);
const imageNaturalHeight = ref(0);
const cropZoom = ref(1);
const cropOffset = ref({ x: 0, y: 0 });
const isDragging = ref(false);

// 拖拽起点快照（指针坐标与初始偏移量），用于计算相对位移
let dragStartX = 0;
let dragStartY = 0;
let dragStartOffsetX = 0;
let dragStartOffsetY = 0;

/** 优先展示刚裁剪生成的本地乐观预览图，否则回退为服务端头像地址 */
const displayAvatarUrl = computed(
  () => previewUrl.value || props.user.avatar
);

const userInitials = computed(() => {
  const name = props.user.name || 'NT';
  return name.slice(0, 2).toUpperCase();
});

/** 根据缩放后的显示宽高与中心偏移量计算裁剪框内图片的实时定位样式 */
const cropImageStyle = computed<CSSProperties>(() => {
  if (!imageLoaded.value) {
    return {};
  }

  const scale = getDisplayScale();
  return {
    width: `${imageNaturalWidth.value * scale}px`,
    height: `${imageNaturalHeight.value * scale}px`,
    transform: `translate(calc(-50% + ${cropOffset.value.x}px), calc(-50% + ${cropOffset.value.y}px))`
  };
});

/** 适配 Slider 所需的数组型 v-model，与标量 cropZoom 双向桥接 */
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

function triggerFileUpload(): void {
  if (isUploading.value || cropDialogOpen.value) return;
  fileInputRef.value?.click();
}

function revokeObjectUrl(url: string | null): void {
  if (url) {
    URL.revokeObjectURL(url);
  }
}

/** 清空原生 file input 的值，保证重复选择同一文件时仍能触发 change 事件 */
function resetFileInput(): void {
  if (fileInputRef.value) {
    fileInputRef.value.value = '';
  }
}

function resetCropState(): void {
  imageLoaded.value = false;
  imageNaturalWidth.value = 0;
  imageNaturalHeight.value = 0;
  cropZoom.value = 1;
  cropOffset.value = { x: 0, y: 0 };
  isDragging.value = false;
}

/** 释放原图 ObjectURL 并复位裁剪参数，避免弹窗关闭后内存泄漏 */
function clearCropSource(): void {
  revokeObjectUrl(sourceImageUrl.value);
  sourceImageUrl.value = null;
  resetCropState();
}

/** 替换本地预览 ObjectURL，自动回收旧 URL */
function setPreviewUrl(url: string | null): void {
  revokeObjectUrl(previewUrl.value);
  previewUrl.value = url;
}

function openCropDialog(file: File): void {
  clearCropSource();
  selectedFileName.value = file.name || 'avatar.jpg';
  sourceImageUrl.value = URL.createObjectURL(file);
  cropDialogOpen.value = true;
}

function closeCropDialog(): void {
  cropDialogOpen.value = false;
}

/** 处理文件选择：限制单文件不超过 5MB，通过校验后进入裁剪弹窗并重置 input */
function onFileSelected(event: Event): void {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];

  if (!file) {
    return;
  }

  const maxSizeInMB = 5;
  if (file.size > maxSizeInMB * 1024 * 1024) {
    toast.error(
      t('avatar.validation.maxSize', { size: maxSizeInMB })
    );
    resetFileInput();
    return;
  }

  openCropDialog(file);
  resetFileInput();
}

function getCropBoxSize(): number {
  const frameSize =
    cropFrameRef.value?.clientWidth ?? DEFAULT_CROP_FRAME_SIZE;
  return Math.max(1, frameSize - CROP_MASK_INSET * 2);
}

function getCropBoxInset(): number {
  const frameSize =
    cropFrameRef.value?.clientWidth ?? DEFAULT_CROP_FRAME_SIZE;
  return Math.max(0, (frameSize - getCropBoxSize()) / 2);
}

function getCropFrameCenter(): number {
  return (
    (cropFrameRef.value?.clientWidth ?? DEFAULT_CROP_FRAME_SIZE) /
    2
  );
}

/** 计算 1x 缩放时的基准比例（类似 cover 模式），确保图片短边恰好完整覆盖圆形裁剪区域 */
function getBaseScale(): number {
  if (!imageNaturalWidth.value || !imageNaturalHeight.value) {
    return 1;
  }

  const cropBoxSize = getCropBoxSize();
  return Math.max(
    cropBoxSize / imageNaturalWidth.value,
    cropBoxSize / imageNaturalHeight.value
  );
}

function getDisplayScale(): number {
  return getBaseScale() * cropZoom.value;
}

function clamp(
  value: number,
  min: number,
  max: number
): number {
  return Math.min(Math.max(value, min), max);
}

/** 将拖拽偏移量约束在允许边界内，防止图片边缘移入裁剪框内部出现留白 */
function clampCropOffset(
  nextOffset = cropOffset.value
): { x: number; y: number } {
  const cropBoxSize = getCropBoxSize();
  const scale = getDisplayScale();
  const displayWidth = imageNaturalWidth.value * scale;
  const displayHeight = imageNaturalHeight.value * scale;
  const maxX = Math.max(0, (displayWidth - cropBoxSize) / 2);
  const maxY = Math.max(0, (displayHeight - cropBoxSize) / 2);
  const clampedOffset = {
    x: clamp(nextOffset.x, -maxX, maxX),
    y: clamp(nextOffset.y, -maxY, maxY)
  };
  cropOffset.value = clampedOffset;
  return clampedOffset;
}

/** 原图加载完成后读取固有分辨率，并在下一渲染帧基于实际容器宽度校正偏移 */
function handleImageLoad(event: Event): void {
  const image = event.target as HTMLImageElement;
  imageNaturalWidth.value = image.naturalWidth;
  imageNaturalHeight.value = image.naturalHeight;
  imageLoaded.value = true;
  cropZoom.value = 1;
  cropOffset.value = { x: 0, y: 0 };
  requestAnimationFrame(() => clampCropOffset());
}

function handleImageError(): void {
  toast.error(t('avatar.feedback.uploadFailed'));
  closeCropDialog();
}

/** 按下指针启动拖拽平移，并使用 setPointerCapture 保证指针滑出画布外仍持续追踪 */
function startDrag(event: PointerEvent): void {
  if (!imageLoaded.value || isUploading.value) return;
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

function dragCrop(event: PointerEvent): void {
  if (!isDragging.value) return;
  clampCropOffset({
    x: dragStartOffsetX + event.clientX - dragStartX,
    y: dragStartOffsetY + event.clientY - dragStartY
  });
}

function stopDrag(event: PointerEvent): void {
  if (!isDragging.value) return;
  isDragging.value = false;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) {
    target.releasePointerCapture(event.pointerId);
  }
}

function setZoom(value: number): void {
  cropZoom.value = clamp(value, MIN_ZOOM, MAX_ZOOM);
  clampCropOffset();
}

function stepZoom(direction: -1 | 1): void {
  setZoom(cropZoom.value + direction * 0.12);
}

function resetCropTransform(): void {
  if (!imageLoaded.value || isUploading.value) return;
  cropZoom.value = MIN_ZOOM;
  cropOffset.value = { x: 0, y: 0 };
  requestAnimationFrame(() => clampCropOffset());
}

function handleWheelZoom(event: WheelEvent): void {
  if (!imageLoaded.value || isUploading.value) return;
  const delta = event.deltaY < 0 ? 0.08 : -0.08;
  setZoom(cropZoom.value + delta);
}

/**
 * 将当前视口内圆形裁剪框对应的像素区域反算回原图坐标系，
 * 绘制到 512x512 离屏 Canvas 并编码为高质量 JPEG Blob（0.92）。
 */
function createCroppedAvatarBlob(): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const image = cropImageRef.value;
    if (!image || !imageLoaded.value) {
      reject(new Error('Image is not ready.'));
      return;
    }

    // 换算原图裁剪起点与边长：先求图片左上角在画布坐标系的位置，再除以显示缩放比还原到 natural 像素
    const cropFrameCenter = getCropFrameCenter();
    const cropBoxSize = getCropBoxSize();
    const cropBoxInset = getCropBoxInset();
    const scale = getDisplayScale();
    const displayWidth = imageNaturalWidth.value * scale;
    const displayHeight = imageNaturalHeight.value * scale;
    const imageLeft =
      cropFrameCenter + cropOffset.value.x - displayWidth / 2;
    const imageTop =
      cropFrameCenter + cropOffset.value.y - displayHeight / 2;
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

function buildCroppedFile(blob: Blob): File {
  const rawName =
    selectedFileName.value.replace(/\.[^.]+$/, '') || 'avatar';
  return new File([blob], `${rawName}-cropped.jpg`, {
    type: 'image/jpeg'
  });
}

/** 确认裁剪：生成裁剪文件、立即展示本地预览并启动上传 */
async function applyCrop(): Promise<void> {
  try {
    const blob = await createCroppedAvatarBlob();
    const croppedFile = buildCroppedFile(blob);
    closeCropDialog();
    setPreviewUrl(URL.createObjectURL(croppedFile));
    await uploadAvatar(croppedFile);
  } catch (error) {
    toast.error(t('avatar.feedback.uploadFailed'));
  }
}

/** 上传裁剪后的头像文件；成功后同步父组件与全局用户 store 并刷新页面，失败则回滚本地预览 */
async function uploadAvatar(file: File): Promise<void> {
  isUploading.value = true;

  const formData = new FormData();
  formData.append('avatar', file);

  try {
    const response = await v2UpdateAvatar(formData);
    if (response.avatarUrl) {
      emit('update:avatar', response.avatarUrl);
      const preferenceStore = usePreferenceStore();
      preferenceStore.updatePreference('user', {
        ...preferenceStore.preferences.user,
        avatarUrl: response.avatarUrl
      });
      if (import.meta.client) {
        window.location.reload();
      }
      toast(t('avatar.feedback.updated'));
    } else {
      throw new Error('API did not return a new avatar URL.');
    }
  } catch (error) {
    toast.error(t('avatar.feedback.uploadFailed'));
    setPreviewUrl(null);
  } finally {
    isUploading.value = false;
  }
}

// 弹窗关闭或组件卸载时统一清理 ObjectURL，防止内存泄漏
watch(cropDialogOpen, open => {
  if (!open) {
    clearCropSource();
  }
});

onBeforeUnmount(() => {
  clearCropSource();
  setPreviewUrl(null);
});
</script>

<template>
  <!-- 可点击头像触发器：悬停展示相机遮罩，上传中展示加载动画 -->
  <div
    class="group/avatar relative w-fit cursor-pointer"
    @click="triggerFileUpload"
  >
    <UserAvatar
      :src="displayAvatarUrl"
      :name="user.name"
      :seed="user.name"
      class="h-24 w-24 text-2xl ring-2 ring-border ring-offset-2 ring-offset-background"
    />

    <div
      v-if="!isUploading"
      class="pointer-events-none absolute inset-0 flex items-center justify-center rounded-full bg-black/0 opacity-0 transition-all group-hover/avatar:bg-black/40 group-hover/avatar:opacity-100"
    >
      <Camera class="h-6 w-6 text-white" />
    </div>

    <div
      v-if="isUploading"
      class="absolute inset-0 flex items-center justify-center rounded-full bg-black/55 backdrop-blur-sm"
    >
      <Loader2 class="h-6 w-6 animate-spin text-white" />
    </div>

    <input
      ref="fileInputRef"
      type="file"
      class="hidden"
      accept="image/png, image/jpeg, image/gif"
      @change="onFileSelected"
    />
  </div>

  <!-- 圆形头像裁剪弹窗：支持拖拽画布、滚轮缩放、滑块微调与复位 -->
  <Dialog v-model:open="cropDialogOpen">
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
        <div
          ref="cropFrameRef"
          class="relative mx-auto aspect-square w-full max-w-80 touch-none select-none overflow-hidden rounded-xl border border-border/60 bg-muted/40 shadow-inner"
          :class="
            imageLoaded && !isUploading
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
            v-if="sourceImageUrl"
            ref="cropImageRef"
            :src="sourceImageUrl"
            :alt="user.name"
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

        <div
          class="grid gap-3 rounded-xl border border-border/60 bg-muted/20 p-3"
        >
          <div class="flex items-center justify-between gap-3">
            <Label
              for="avatar-crop-zoom"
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
              :disabled="!imageLoaded || isUploading"
              @click.stop="stepZoom(-1)"
            >
              <Minus class="h-3.5 w-3.5" />
              <span class="sr-only">{{
                t('avatar.crop.zoomOut')
              }}</span>
            </button>
            <Slider
              id="avatar-crop-zoom"
              v-model="zoomValue"
              class="flex-1"
              :min="MIN_ZOOM"
              :max="MAX_ZOOM"
              :step="0.01"
              :disabled="!imageLoaded || isUploading"
              :aria-label="t('avatar.crop.zoom')"
            />
            <button
              type="button"
              class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
              :disabled="!imageLoaded || isUploading"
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
              :disabled="!imageLoaded || isUploading"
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
          :disabled="isUploading"
          @click="closeCropDialog"
        >
          <X class="h-3.5 w-3.5" />
          {{ t('common.cancel') }}
        </Button>
        <Button
          type="button"
          class="h-9 rounded-md shadow-xs"
          :disabled="!imageLoaded || isUploading"
          @click="applyCrop"
        >
          <Loader2
            v-if="isUploading"
            class="h-3.5 w-3.5 animate-spin"
          />
          <Crop v-else class="h-3.5 w-3.5" />
          {{ t('avatar.crop.apply') }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
