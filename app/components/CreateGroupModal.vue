<!--
  文件职责：创建群组弹窗表单组件，采集群名称、简介、分类、标签、隐私策略，并编排群头像裁剪上传与群封面图上传流程。
  核心流程：选择头像后先在 GroupAvatarCropDialog 裁剪再调用 v2UploadMedia 上传 -> 校验必填字段并归一化标签 -> 派发 create 事件并关闭弹窗。
  上下游交互：子组件依赖 GroupAvatarCropDialog 与媒体上传服务 v2UploadMedia；向上派发 update:open 与 create(CreateGroupData)。
  关键不变量：弹窗关闭或组件卸载时必须清空表单并撤销待裁剪头像的 ObjectURL，防止内存泄漏或状态残留。
-->
<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import {
  Camera,
  Globe,
  ImagePlus,
  Loader2,
  Lock,
  Shield,
  X
} from 'lucide-vue-next';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import {
  RadioGroup,
  RadioGroupItem
} from '@/components/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { toast } from 'vue-sonner';
import GroupAvatarCropDialog from './GroupAvatarCropDialog.vue';
import { v2UploadMedia } from '@/services';
import type {
  CreateGroupData,
  GroupCategory
} from '@/types/groups';
import { normalizeAssetUrl } from '@/utils/assets';

export type { CreateGroupData } from '@/types/groups';
const { t } = useAppLocale();

/** 组件入参：控制创建群组弹窗的受控开关 */
const props = defineProps<{
  open: boolean;
}>();

/** 组件事件：同步弹窗显隐状态、提交校验通过的建群表单数据 */
const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'create', data: CreateGroupData): void;
}>();

// 表单数据
const formData = ref<CreateGroupData>({
  name: '',
  description: '',
  avatar: '',
  coverImage: '',
  privacy: 'public',
  category: 'tech',
  tags: []
});
/** 标签原始输入字符串，提交时经 normalizeTags 拆分去重 */
const tagsText = ref('');
const avatarInputRef = ref<HTMLInputElement | null>(null);
const coverInputRef = ref<HTMLInputElement | null>(null);
const isAvatarUploading = ref(false);
const isCoverUploading = ref(false);
const avatarCropDialogOpen = ref(false);
/** 交给裁剪弹窗的本地 ObjectURL，关闭或卸载时需主动 revoke */
const avatarCropSourceUrl = ref<string | null>(null);
const avatarCropFileName = ref('avatar.jpg');

// 重置表单
/** 弹窗关闭时还原全部字段默认值、清空文件输入并回收临时裁剪预览 URL */
watch(
  () => props.open,
  isOpen => {
    if (!isOpen) {
      formData.value = {
        name: '',
        description: '',
        avatar: '',
        coverImage: '',
        privacy: 'public',
        category: 'tech',
        tags: []
      };
      tagsText.value = '';
      isAvatarUploading.value = false;
      isCoverUploading.value = false;
      resetAvatarInput();
      resetCoverInput();
      closeAvatarCropDialog();
    }
  }
);

// 分类选项
const categoryOptions = [
  { value: 'tech', labelKey: 'groups.filters.category.tech' },
  { value: 'game', labelKey: 'groups.filters.category.game' },
  { value: 'music', labelKey: 'groups.filters.category.music' },
  { value: 'art', labelKey: 'groups.filters.category.art' },
  { value: 'life', labelKey: 'groups.filters.category.life' },
  { value: 'study', labelKey: 'groups.filters.category.study' },
  { value: 'work', labelKey: 'groups.filters.category.work' },
  { value: 'other', labelKey: 'groups.filters.category.other' }
];

/**
 * 归一化群组标签输入：按中英文逗号及空白切分，去除前导 `#`，单标签截断至 50 字符，
 * 执行大小写不敏感去重并最多保留 8 个标签。
 */
function normalizeTags(value: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value.split(/[,，\s]+/)) {
    const tag = raw.replace(/^#/, '').trim().slice(0, 50);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length >= 8) break;
  }
  return result;
}

// 隐私选项
const privacyOptions = [
  {
    value: 'public' as const,
    labelKey: 'groups.filters.privacy.public',
    descriptionKey: 'groups.create.privacy.publicDescription',
    icon: Globe
  },
  {
    value: 'private' as const,
    labelKey: 'groups.filters.privacy.private',
    descriptionKey: 'groups.create.privacy.privateDescription',
    icon: Lock
  },
  {
    value: 'secret' as const,
    labelKey: 'groups.filters.privacy.secret',
    descriptionKey: 'groups.create.privacy.secretDescription',
    icon: Shield
  }
];

// 更新分类
/** 校验下拉组件返回值位于预设分类白名单内后再写入表单，防止非法枚举值 */
const updateCategory = (value: unknown) => {
  const next = String(value);
  if (
    categoryOptions.some(option => option.value === next)
  ) {
    formData.value.category = next as GroupCategory;
  }
};

/** 清空隐藏文件输入框 value，确保用户取消后重选同一文件仍触发 change */
const resetAvatarInput = () => {
  if (avatarInputRef.value) {
    avatarInputRef.value.value = '';
  }
};

const resetCoverInput = () => {
  if (coverInputRef.value) {
    coverInputRef.value.value = '';
  }
};

const triggerAvatarUpload = () => {
  if (isAvatarUploading.value || avatarCropDialogOpen.value) return;
  avatarInputRef.value?.click();
};

const triggerCoverUpload = () => {
  if (isCoverUploading.value) return;
  coverInputRef.value?.click();
};

const clearAvatar = () => {
  if (isAvatarUploading.value) return;
  formData.value.avatar = '';
  resetAvatarInput();
};

const clearCover = () => {
  if (isCoverUploading.value) return;
  formData.value.coverImage = '';
  resetCoverInput();
};

/** 校验所选图片文件的 MIME 类型与体积上限（单位 MB），不合法时弹出错误提示 */
function isValidImageFile(file: File, maxSizeInMB: number): boolean {
  if (!file.type.startsWith('image/')) {
    toast.error(t('avatar.validation.imageOnly'));
    return false;
  }

  if (file.size > maxSizeInMB * 1024 * 1024) {
    toast.error(
      t('avatar.validation.maxSize', { size: maxSizeInMB })
    );
    return false;
  }

  return true;
}

/** 将头像或封面文件封装为 FormData 上传至媒体服务，返回可展示的公开 URL */
async function uploadGroupImage(
  file: File,
  altText: string
): Promise<string> {
  const body = new FormData();
  body.append('file', file);
  body.append('alt_text', altText || file.name);
  const media = await v2UploadMedia(body);
  return media.public_url;
}

/** 安全释放本地临时 Blob URL */
function revokeObjectUrl(url: string | null): void {
  if (url) {
    URL.revokeObjectURL(url);
  }
}

/** 关闭头像裁剪弹窗并立即回收其占用的 ObjectURL */
function closeAvatarCropDialog(): void {
  avatarCropDialogOpen.value = false;
  revokeObjectUrl(avatarCropSourceUrl.value);
  avatarCropSourceUrl.value = null;
}

/** 为新选中的头像创建本地预览 URL 并打开裁剪弹窗（先回收旧 URL 避免泄漏） */
function openAvatarCropDialog(file: File): void {
  closeAvatarCropDialog();
  avatarCropFileName.value = file.name || 'avatar.jpg';
  avatarCropSourceUrl.value = URL.createObjectURL(file);
  avatarCropDialogOpen.value = true;
}

/** 头像选择回调：校验通过（最大 5MB）后进入裁剪流程而非直接上传 */
const handleAvatarSelected = async (event: Event) => {
  const target = event.target as HTMLInputElement | null;
  const file = target?.files?.[0];
  resetAvatarInput();

  if (!file) return;

  if (!isValidImageFile(file, 5)) return;

  openAvatarCropDialog(file);
};

/** 裁剪确认回调：关闭裁剪弹窗并上传裁剪后的正方形头像，仅在主弹窗仍打开时回填表单 */
async function handleAvatarCropApply(file: File): Promise<void> {
  closeAvatarCropDialog();
  isAvatarUploading.value = true;
  try {
    if (props.open) {
      formData.value.avatar = await uploadGroupImage(
        file,
        formData.value.name || file.name
      );
    }
  } catch (error) {
    toast.error(t('avatar.feedback.uploadFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    isAvatarUploading.value = false;
  }
}

/** 封面图选择回调：校验通过（最大 8MB）后直接上传并回填 coverImage */
const handleCoverSelected = async (event: Event) => {
  const target = event.target as HTMLInputElement | null;
  const file = target?.files?.[0];
  resetCoverInput();

  if (!file) return;

  if (!isValidImageFile(file, 8)) return;

  isCoverUploading.value = true;
  try {
    if (props.open) {
      formData.value.coverImage = await uploadGroupImage(
        file,
        formData.value.name || file.name
      );
    }
  } catch (error) {
    toast.error(t('avatar.feedback.uploadFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    isCoverUploading.value = false;
  }
};

// 提交表单
/** 校验名称、简介与分类非空，附加归一化标签后向上派发 create 事件并关闭弹窗 */
const handleSubmit = () => {
  if (!formData.value.name.trim()) {
    toast.error(t('groups.create.validation.nameRequired'));
    return;
  }
  if (!formData.value.description.trim()) {
    toast.error(t('groups.create.validation.descriptionRequired'));
    return;
  }
  if (!formData.value.category) {
    toast.error(t('groups.create.validation.categoryRequired'));
    return;
  }

  emit('create', {
    ...formData.value,
    tags: normalizeTags(tagsText.value)
  });
  emit('update:open', false);
};

const closeDialog = () => {
  emit('update:open', false);
};

onBeforeUnmount(() => {
  closeAvatarCropDialog();
});
</script>

<template>
  <Dialog :open="open" @update:open="closeDialog">
    <DialogContent class="max-w-lg sm:max-h-[90vh] sm:overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{{ t('groups.create.title') }}</DialogTitle>
        <DialogDescription>
          {{ t('groups.create.description') }}
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-5 py-2">
        <!-- 群头像选择与预览区（选图后拉起裁剪弹窗） -->
        <div class="flex items-start gap-4">
          <div class="relative">
            <input
              ref="avatarInputRef"
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              class="hidden"
              @change="handleAvatarSelected"
            >
            <Avatar class="h-20 w-20 rounded-xl ring-1 ring-border">
              <AvatarImage
                v-if="formData.avatar"
                :src="normalizeAssetUrl(formData.avatar)"
                class="rounded-xl"
              />
              <AvatarFallback class="rounded-xl bg-muted text-2xl font-semibold">
                {{ formData.name.charAt(0) || '?' }}
              </AvatarFallback>
            </Avatar>
            <Button
              type="button"
              variant="secondary"
              size="icon"
              class="absolute -bottom-1 -right-1 h-7 w-7 rounded-full border border-border shadow-sm"
              :disabled="isAvatarUploading"
              :aria-label="t('groups.create.avatar')"
              @click="triggerAvatarUpload"
            >
              <Loader2
                v-if="isAvatarUploading"
                class="h-3.5 w-3.5 animate-spin"
              />
              <Camera v-else class="h-3.5 w-3.5" />
            </Button>
            <button
              v-if="formData.avatar"
              type="button"
              class="absolute -right-2 -top-2 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-colors hover:bg-muted hover:text-foreground"
              :disabled="isAvatarUploading"
              :aria-label="t('common.cancel')"
              @click="clearAvatar"
            >
              <X class="h-3 w-3" />
            </button>
          </div>
          <div class="min-w-0 flex-1">
            <Label class="text-sm font-medium">
              {{ t('groups.create.avatar') }}
            </Label>
            <p class="mt-1 text-xs text-muted-foreground">
              {{ t('groups.create.avatarDescription') }}
            </p>
          </div>
        </div>

        <div class="space-y-2">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="min-w-0">
              <Label class="text-sm font-medium">
                {{ t('groups.create.cover') }}
              </Label>
              <p class="mt-1 text-xs text-muted-foreground">
                {{ t('groups.create.coverDescription') }}
              </p>
            </div>
            <div class="flex shrink-0 gap-1.5">
              <input
                ref="coverInputRef"
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                class="hidden"
                @change="handleCoverSelected"
              >
              <Button
                type="button"
                variant="outline"
                size="icon"
                class="h-8 w-8"
                :disabled="isCoverUploading"
                :aria-label="t('groups.create.cover')"
                @click="triggerCoverUpload"
              >
                <Loader2
                  v-if="isCoverUploading"
                  class="h-3.5 w-3.5 animate-spin"
                />
                <ImagePlus v-else class="h-3.5 w-3.5" />
              </Button>
              <Button
                v-if="formData.coverImage"
                type="button"
                variant="outline"
                size="icon"
                class="h-8 w-8"
                :disabled="isCoverUploading"
                :aria-label="t('common.cancel')"
                @click="clearCover"
              >
                <X class="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
          <div
            class="relative h-28 overflow-hidden rounded-lg border border-border/60 bg-muted/30"
          >
            <img
              v-if="formData.coverImage"
              :src="normalizeAssetUrl(formData.coverImage)"
              :alt="formData.name || t('groups.create.cover')"
              class="h-full w-full object-cover"
            >
            <div
              v-else
              class="flex h-full flex-col items-center justify-center gap-1.5 text-muted-foreground"
            >
              <ImagePlus class="h-5 w-5" />
              <span class="text-xs">
                {{ t('groups.create.coverDescription') }}
              </span>
            </div>
          </div>
        </div>

        <div class="space-y-1.5">
          <Label for="name" class="text-sm font-medium">
            {{ t('groups.create.name') }}
          </Label>
          <Input
            id="name"
            v-model="formData.name"
            :placeholder="t('groups.create.namePlaceholder')"
            maxlength="50"
            class="h-9 shadow-xs"
          />
          <p class="text-right tabular-nums text-xs text-muted-foreground">
            {{ formData.name.length }} / 50
          </p>
        </div>

        <div class="space-y-1.5">
          <Label for="description" class="text-sm font-medium">
            {{ t('groups.create.groupDescriptionLabel') }}
          </Label>
          <Textarea
            id="description"
            v-model="formData.description"
            :placeholder="t('groups.create.groupDescriptionPlaceholder')"
            rows="3"
            maxlength="500"
            class="min-h-20 resize-none shadow-xs"
          />
          <p class="text-right tabular-nums text-xs text-muted-foreground">
            {{ formData.description.length }} / 500
          </p>
        </div>

        <div class="space-y-1.5">
          <Label class="text-sm font-medium">
            {{ t('groups.create.category') }}
          </Label>
          <Select
            :model-value="formData.category"
            @update:model-value="updateCategory"
          >
            <SelectTrigger class="h-9">
              <SelectValue :placeholder="t('groups.create.categoryPlaceholder')" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="option in categoryOptions"
                :key="option.value"
                :value="option.value"
              >
                {{ t(option.labelKey) }}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div class="space-y-1.5">
          <Label for="group-tags" class="text-sm font-medium">
            {{ t('groups.create.tags') }}
          </Label>
          <Input
            id="group-tags"
            v-model="tagsText"
            :placeholder="t('groups.create.tagsPlaceholder')"
            maxlength="160"
            class="h-9 shadow-xs"
          />
          <p class="text-xs text-muted-foreground">
            {{ t('groups.create.tagsHint') }}
          </p>
        </div>

        <div class="space-y-2">
          <Label class="text-sm font-medium">
            {{ t('groups.create.privacySettings') }}
          </Label>
          <RadioGroup
            v-model="formData.privacy"
            class="space-y-2"
          >
            <label
              v-for="option in privacyOptions"
              :key="option.value"
              :for="option.value"
              class="flex cursor-pointer items-start gap-3 rounded-lg border border-border/60 p-3 transition-colors hover:bg-muted/40"
              :class="{
                'border-ring/60 bg-primary/[0.03] ring-2 ring-ring/20':
                  formData.privacy === option.value
              }"
            >
              <RadioGroupItem
                :value="option.value"
                :id="option.value"
                class="mt-0.5"
              />
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <component
                    :is="option.icon"
                    class="h-3.5 w-3.5 text-muted-foreground"
                  />
                  <span class="text-sm font-medium">
                    {{ t(option.labelKey) }}
                  </span>
                </div>
                <p class="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {{ t(option.descriptionKey) }}
                </p>
              </div>
            </label>
          </RadioGroup>
        </div>
      </div>

      <DialogFooter class="gap-2 sm:gap-0">
        <Button
          class="w-full sm:w-auto"
          variant="outline"
          @click="closeDialog"
        >
          {{ t('common.cancel') }}
        </Button>
        <Button
          class="w-full sm:w-auto"
          :disabled="isAvatarUploading || isCoverUploading"
          @click="handleSubmit"
        >
          {{ t('groups.actions.create') }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <!-- 群头像裁剪子弹窗：确认后回调上传，取消关闭时回收本地预览 URL -->
  <GroupAvatarCropDialog
    v-model:open="avatarCropDialogOpen"
    :source-url="avatarCropSourceUrl"
    :file-name="avatarCropFileName"
    :alt="formData.name || t('groups.create.avatar')"
    @update:open="
      value => {
        if (!value) closeAvatarCropDialog()
      }
    "
    @apply="handleAvatarCropApply"
  />
</template>
