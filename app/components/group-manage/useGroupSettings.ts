import { reactive, ref } from 'vue';
import { toast } from 'vue-sonner';
import { updateGroup } from '@/services/groups';
import { v2UploadMedia } from '@/services';
import type { Group, GroupCategory, UpdateGroupData } from '@/types/groups';
import type { ComputedRef } from 'vue';

export function useGroupSettings(
  props: Readonly<{ open: boolean; group: Group | null }>,
  canEditSettings: ComputedRef<boolean | undefined>,
  onUpdated: (group: Group) => void
) {
  const { t } = useAppLocale();
  const saving = ref(false);
  const avatarInputRef = ref<HTMLInputElement | null>(null);
  const coverInputRef = ref<HTMLInputElement | null>(null);
  const uploadingAvatar = ref(false);
  const uploadingCover = ref(false);
  const avatarCropDialogOpen = ref(false);
  const avatarCropSourceUrl = ref<string | null>(null);
  const avatarCropFileName = ref('avatar.jpg');

  const form = reactive<UpdateGroupData>({
    name: '',
    description: '',
    avatar: '',
    coverImage: '',
    privacy: 'public',
    joinApproval: false,
    postPermission: 'all',
    category: null,
    tags: []
  });
  const tagsText = ref('');

  function resetForm(group: Group): void {
    form.name = group.name;
    form.description = group.description;
    form.avatar = group.avatar;
    form.coverImage = group.coverImage ?? '';
    form.privacy = group.privacy;
    form.joinApproval = group.joinApproval;
    form.postPermission = group.postPermission;
    form.category = group.category ?? null;
    form.tags = group.tags ?? [];
    tagsText.value = (group.tags ?? []).join(', ');
    uploadingAvatar.value = false;
    uploadingCover.value = false;
    resetAvatarInput();
    resetCoverInput();
    closeAvatarCropDialog();
  }

  function updatePrivacy(value: unknown): void {
    const next = String(value);
    if (
      next === 'public' ||
      next === 'private' ||
      next === 'secret'
    ) {
      form.privacy = next;
    }
  }

  function updatePostPermission(value: unknown): void {
    const next = String(value);
    if (
      next === 'all' ||
      next === 'admin_only' ||
      next === 'moderator_up'
    ) {
      form.postPermission = next;
    }
  }

  function updateCategory(value: unknown): void {
    const next = String(value);
    if (
      next === 'tech' ||
      next === 'game' ||
      next === 'music' ||
      next === 'art' ||
      next === 'life' ||
      next === 'study' ||
      next === 'work' ||
      next === 'other'
    ) {
      form.category = next as GroupCategory;
    }
  }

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

  function resetAvatarInput(): void {
    if (avatarInputRef.value) {
      avatarInputRef.value.value = '';
    }
  }

  function resetCoverInput(): void {
    if (coverInputRef.value) {
      coverInputRef.value.value = '';
    }
  }

  function triggerAvatarUpload(): void {
    if (
      !canEditSettings.value ||
      uploadingAvatar.value ||
      avatarCropDialogOpen.value
    ) {
      return;
    }
    avatarInputRef.value?.click();
  }

  function triggerCoverUpload(): void {
    if (!canEditSettings.value || uploadingCover.value) return;
    coverInputRef.value?.click();
  }

  function clearAvatar(): void {
    if (!canEditSettings.value || uploadingAvatar.value) return;
    form.avatar = '';
    resetAvatarInput();
  }

  function clearCover(): void {
    if (!canEditSettings.value || uploadingCover.value) return;
    form.coverImage = '';
    resetCoverInput();
  }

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

  function revokeObjectUrl(url: string | null): void {
    if (url) {
      URL.revokeObjectURL(url);
    }
  }

  function closeAvatarCropDialog(): void {
    avatarCropDialogOpen.value = false;
    revokeObjectUrl(avatarCropSourceUrl.value);
    avatarCropSourceUrl.value = null;
  }

  function openAvatarCropDialog(file: File): void {
    closeAvatarCropDialog();
    avatarCropFileName.value = file.name || 'avatar.jpg';
    avatarCropSourceUrl.value = URL.createObjectURL(file);
    avatarCropDialogOpen.value = true;
  }

  async function handleAvatarSelected(event: Event): Promise<void> {
    const target = event.target as HTMLInputElement | null;
    const file = target?.files?.[0];
    resetAvatarInput();

    if (!file || !isValidImageFile(file, 5)) return;

    openAvatarCropDialog(file);
  }

  async function handleAvatarCropApply(file: File): Promise<void> {
    closeAvatarCropDialog();
    uploadingAvatar.value = true;
    try {
      form.avatar = await uploadGroupImage(
        file,
        form.name || props.group?.name || file.name
      );
    } catch (error) {
      toast.error(t('avatar.feedback.uploadFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      uploadingAvatar.value = false;
    }
  }

  async function handleCoverSelected(event: Event): Promise<void> {
    const target = event.target as HTMLInputElement | null;
    const file = target?.files?.[0];
    resetCoverInput();

    if (!file || !isValidImageFile(file, 8)) return;

    uploadingCover.value = true;
    try {
      form.coverImage = await uploadGroupImage(
        file,
        form.name || props.group?.name || file.name
      );
    } catch (error) {
      toast.error(t('avatar.feedback.uploadFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      uploadingCover.value = false;
    }
  }

  async function saveSettings(): Promise<void> {
    if (!props.group) return;
    if (!form.name.trim()) {
      toast.error(t('groups.manage.validation.nameRequired'));
      return;
    }

    saving.value = true;
    try {
      const updated = await updateGroup(props.group.id, {
        ...form,
        name: form.name.trim(),
        description: form.description.trim(),
        avatar: form.avatar.trim(),
        coverImage: form.coverImage.trim(),
        category: form.category,
        tags: normalizeTags(tagsText.value)
      });
      onUpdated(updated);
      toast.success(t('groups.manage.feedback.updated'));
    } catch (error) {
      toast.error(t('groups.manage.feedback.updateFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      saving.value = false;
    }
  }

  return {
    form, tagsText, updatePrivacy, updatePostPermission, updateCategory,
    avatarInputRef, coverInputRef, uploadingAvatar, uploadingCover,
    handleAvatarSelected, handleCoverSelected, triggerAvatarUpload,
    triggerCoverUpload, clearAvatar, clearCover,
    avatarCropDialogOpen, avatarCropSourceUrl, avatarCropFileName,
    closeAvatarCropDialog, handleAvatarCropApply, saving, saveSettings, resetForm
  };
}
