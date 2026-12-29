<script setup lang="ts">
import {
  Camera,
  ImagePlus,
  Loader2,
  Settings,
  Users,
  X
} from 'lucide-vue-next';
import { TabsContent } from '@/components/ui/tabs';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type { GroupPrivacy } from '@/types/groups';
import type { V2GroupPostPermission } from '@/types/v2';
import { normalizeAssetUrl } from '@/utils/assets';
import type { useGroupSettings } from './useGroupSettings';

const props = defineProps<{
  state: ReturnType<typeof useGroupSettings>;
  canEditSettings?: boolean;
}>();
const { t } = useAppLocale();
const {
  form, tagsText, updatePrivacy, updatePostPermission, updateCategory,
  avatarInputRef, coverInputRef, uploadingAvatar, uploadingCover,
  handleAvatarSelected, handleCoverSelected, triggerAvatarUpload,
  triggerCoverUpload, clearAvatar, clearCover
} = props.state;

const privacyOptions: Array<{
  value: GroupPrivacy;
  labelKey: string;
}> = [
  { value: 'public', labelKey: 'groups.filters.privacy.public' },
  { value: 'private', labelKey: 'groups.filters.privacy.private' },
  { value: 'secret', labelKey: 'groups.filters.privacy.secret' }
];

const categoryOptions = [
  { value: 'tech' as const, labelKey: 'groups.filters.category.tech' },
  { value: 'game' as const, labelKey: 'groups.filters.category.game' },
  { value: 'music' as const, labelKey: 'groups.filters.category.music' },
  { value: 'art' as const, labelKey: 'groups.filters.category.art' },
  { value: 'life' as const, labelKey: 'groups.filters.category.life' },
  { value: 'study' as const, labelKey: 'groups.filters.category.study' },
  { value: 'work' as const, labelKey: 'groups.filters.category.work' },
  { value: 'other' as const, labelKey: 'groups.filters.category.other' }
];

const postPermissionOptions: Array<{
  value: V2GroupPostPermission;
  labelKey: string;
}> = [
  {
    value: 'all',
    labelKey: 'groups.manage.postPermission.all'
  },
  {
    value: 'moderator_up',
    labelKey: 'groups.manage.postPermission.moderator_up'
  },
  {
    value: 'admin_only',
    labelKey: 'groups.manage.postPermission.admin_only'
  }
];
</script>

<template>
  <TabsContent value="settings" class="mt-0 grid gap-5 data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=active]:duration-200 motion-reduce:animate-none">
    <section
      class="grid gap-4 rounded-xl border bg-card p-5 shadow-[var(--card-surface-shadow)]"
    >
      <div class="flex items-center gap-2">
        <span
          class="flex h-7 w-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
        >
          <Settings class="h-4 w-4" />
        </span>
        <h3 class="text-sm font-semibold tracking-tight">
          {{ t('groups.manage.tabs.settings') }}
        </h3>
      </div>

      <div class="grid gap-4 md:grid-cols-2">
        <div class="grid gap-1.5">
          <Label
            for="manage-group-name"
            class="text-xs font-medium"
          >
            {{ t('groups.manage.fields.name') }}
          </Label>
          <Input
            id="manage-group-name"
            v-model="form.name"
            maxlength="50"
            class="h-9 shadow-xs"
            :disabled="!canEditSettings"
          />
        </div>
        <div class="grid gap-1.5">
          <Label class="text-xs font-medium">
            {{ t('groups.manage.fields.privacy') }}
          </Label>
          <Select
            :model-value="form.privacy"
            :disabled="!canEditSettings"
            @update:model-value="updatePrivacy"
          >
            <SelectTrigger class="h-9 shadow-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="option in privacyOptions"
                :key="option.value"
                :value="option.value"
              >
                {{ t(option.labelKey) }}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div class="grid gap-1.5">
        <Label
          for="manage-group-description"
          class="text-xs font-medium"
        >
          {{ t('groups.manage.fields.description') }}
        </Label>
        <Textarea
          id="manage-group-description"
          v-model="form.description"
          maxlength="500"
          class="min-h-24 resize-none shadow-xs"
          :disabled="!canEditSettings"
        />
      </div>

      <div class="grid gap-4 md:grid-cols-2">
        <div class="grid gap-1.5">
          <Label class="text-xs font-medium">
            {{ t('groups.manage.fields.category') }}
          </Label>
          <Select
            :model-value="form.category ?? ''"
            :disabled="!canEditSettings"
            @update:model-value="updateCategory"
          >
            <SelectTrigger class="h-9 shadow-xs">
              <SelectValue
                :placeholder="t('groups.create.categoryPlaceholder')"
              />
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
        <div class="grid gap-1.5">
          <Label
            for="manage-group-tags"
            class="text-xs font-medium"
          >
            {{ t('groups.manage.fields.tags') }}
          </Label>
          <Input
            id="manage-group-tags"
            v-model="tagsText"
            :placeholder="t('groups.create.tagsPlaceholder')"
            maxlength="160"
            class="h-9 shadow-xs"
            :disabled="!canEditSettings"
          />
          <p class="text-[11px] text-muted-foreground">
            {{ t('groups.create.tagsHint') }}
          </p>
        </div>
      </div>
    </section>

    <section
      class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none"
    >
      <div class="flex items-center gap-2">
        <span
          class="flex h-7 w-7 items-center justify-center rounded-md bg-violet-500/10 text-violet-600 dark:text-violet-400"
        >
          <ImagePlus class="h-4 w-4" />
        </span>
        <h3 class="text-sm font-semibold tracking-tight">
          {{ t('groups.manage.fields.cover') }}
        </h3>
      </div>

      <div class="grid gap-4 md:grid-cols-[220px_minmax(0,1fr)]">
        <div class="grid gap-2">
          <Label
            for="manage-group-avatar"
            class="text-xs font-medium"
          >
            {{ t('groups.manage.fields.avatar') }}
          </Label>
          <input
            ref="avatarInputRef"
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            class="hidden"
            @change="handleAvatarSelected"
          >
          <div class="flex items-center gap-3">
            <Avatar class="h-16 w-16 ring-1 ring-border">
              <AvatarImage
                v-if="form.avatar"
                :src="normalizeAssetUrl(form.avatar)"
              />
              <AvatarFallback
                class="bg-primary/10 text-base font-semibold text-primary"
              >
                {{ form.name.slice(0, 1) || '?' }}
              </AvatarFallback>
            </Avatar>
            <div class="flex gap-2">
              <button
                type="button"
                class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                :disabled="
                  !canEditSettings || uploadingAvatar
                "
                :aria-label="
                  t('groups.manage.fields.avatar')
                "
                @click="triggerAvatarUpload"
              >
                <Loader2
                  v-if="uploadingAvatar"
                  class="h-3.5 w-3.5 animate-spin"
                />
                <Camera v-else class="h-3.5 w-3.5" />
              </button>
              <button
                v-if="form.avatar"
                type="button"
                class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                :disabled="
                  !canEditSettings || uploadingAvatar
                "
                :aria-label="t('common.cancel')"
                @click="clearAvatar"
              >
                <X class="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <Input
            id="manage-group-avatar"
            v-model="form.avatar"
            class="h-9 shadow-xs"
            :disabled="!canEditSettings"
          />
        </div>
        <div class="grid gap-2">
          <div class="flex items-center justify-between gap-3">
            <Label
              for="manage-group-cover"
              class="text-xs font-medium"
            >
              {{ t('groups.manage.fields.cover') }}
            </Label>
            <div class="flex shrink-0 gap-2">
              <input
                ref="coverInputRef"
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                class="hidden"
                @change="handleCoverSelected"
              >
              <button
                type="button"
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                :disabled="
                  !canEditSettings || uploadingCover
                "
                :aria-label="
                  t('groups.manage.fields.cover')
                "
                @click="triggerCoverUpload"
              >
                <Loader2
                  v-if="uploadingCover"
                  class="h-3.5 w-3.5 animate-spin"
                />
                <ImagePlus v-else class="h-3.5 w-3.5" />
              </button>
              <button
                v-if="form.coverImage"
                type="button"
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                :disabled="
                  !canEditSettings || uploadingCover
                "
                :aria-label="t('common.cancel')"
                @click="clearCover"
              >
                <X class="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <div
            class="relative h-32 overflow-hidden rounded-lg border border-border/60 bg-muted/40"
          >
            <img
              v-if="form.coverImage"
              :src="normalizeAssetUrl(form.coverImage)"
              :alt="form.name"
              class="h-full w-full object-cover"
            >
            <div
              v-else
              class="flex h-full items-center justify-center text-muted-foreground"
            >
              <ImagePlus class="h-6 w-6" />
            </div>
          </div>
          <Input
            id="manage-group-cover"
            v-model="form.coverImage"
            class="h-9 shadow-xs"
            :disabled="!canEditSettings"
          />
        </div>
      </div>
    </section>

    <section
      class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none"
    >
      <div class="flex items-center gap-2">
        <span
          class="flex h-7 w-7 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
        >
          <Users class="h-4 w-4" />
        </span>
        <h3 class="text-sm font-semibold tracking-tight">
          {{ t('groups.manage.fields.postPermission') }}
        </h3>
      </div>

      <div class="grid gap-4 md:grid-cols-2">
        <div
          class="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 p-3"
        >
          <div class="min-w-0 grid gap-0.5">
            <Label class="text-xs font-medium">
              {{ t('groups.manage.fields.joinApproval') }}
            </Label>
            <p class="text-[11px] text-muted-foreground">
              {{ t('groups.manage.fields.joinApprovalHint') }}
            </p>
          </div>
          <Switch
            :model-value="form.joinApproval"
            :disabled="!canEditSettings"
            @update:model-value="
              form.joinApproval = Boolean($event)
            "
          />
        </div>

        <div class="grid gap-1.5">
          <Label class="text-xs font-medium">
            {{ t('groups.manage.fields.postPermission') }}
          </Label>
          <Select
            :model-value="form.postPermission"
            :disabled="!canEditSettings"
            @update:model-value="updatePostPermission"
          >
            <SelectTrigger class="h-9 shadow-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="option in postPermissionOptions"
                :key="option.value"
                :value="option.value"
              >
                {{ t(option.labelKey) }}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
    </section>
  </TabsContent>
</template>
