<script setup lang="ts">
import { computed } from 'vue';
import { BarChart3, Eye, Loader2, Pencil, Trash2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import AnimatedNumber from '@/components/motion/AnimatedNumber.vue';
import PrivateMediaDownload from '@/components/PrivateMediaDownload.vue';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue
} from '@/components/ui/select';
import { markdownBytes, maxMarkdownBytes } from '@/utils/post-markdown';
import type { AccountPostManager } from '@/composables/useAccountPostManager';

const { manager } = defineProps<{ manager: AccountPostManager }>();
const {
  t,
  selectedPost,
  selectedAnalytics,
  analyticsLoading,
  saving,
  editForm,
  removedMediaIds,
  removePrivateAttachments,
  isPublishingPrivateMedia,
  updateAttachmentSelection,
  canSaveEdit,
  visibilityOptions,
  saveSelectedPost,
  askDelete,
  openSelectedPost
} = manager;

const languageOptions = [
  { value: 'zh', labelKey: 'account.posts.language.zh' },
  { value: 'en', labelKey: 'account.posts.language.en' },
  { value: 'ja', labelKey: 'account.posts.language.ja' },
  { value: 'ko', labelKey: 'account.posts.language.ko' }
];

const selectedStats = computed(() => {
  const post = selectedPost.value;
  const analytics = selectedAnalytics.value;
  if (!post) return null;
  return {
    views: analytics?.views ?? post.counts.views,
    likes: analytics?.likes ?? post.counts.likes,
    comments: analytics?.comments ?? post.counts.comments,
    replies: analytics?.replies ?? post.counts.replies,
    retweets: analytics?.retweets ?? post.counts.retweets,
    engagementScore:
      analytics?.engagementScore ?? post.counts.engagementScore,
    likeRate: analytics?.likeRate ?? 0
  };
});
</script>

<template>
  <section
    class="grid min-w-0 overflow-hidden rounded-xl border border-border/60 bg-card shadow-none"
  >
    <header
      class="flex items-start gap-3 border-b border-border/60 bg-background/60 px-5 py-4 backdrop-blur"
    >
      <span
        class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
      >
        <Pencil class="h-4 w-4" />
      </span>
      <div class="min-w-0 grid gap-0.5">
        <h3 class="text-base font-semibold tracking-tight">
          {{ t('account.posts.detailTitle') }}
        </h3>
        <p class="text-xs text-muted-foreground">
          {{ t('account.posts.detailDescription') }}
        </p>
      </div>
    </header>

    <div class="p-5">
      <AppEmptyState
        v-if="!selectedPost"
        compact
        :icon="BarChart3"
        :title="t('account.posts.noSelection')"
        class="py-12"
      />

      <div v-else class="grid gap-5">
        <div class="grid grid-cols-2 gap-3">
          <div
            v-for="metric in [
              {
                label: t('account.posts.metrics.views'),
                value: selectedStats?.views ?? 0
              },
              {
                label: t('account.posts.metrics.likes'),
                value: selectedStats?.likes ?? 0
              },
              {
                label: t('account.posts.metrics.comments'),
                value: selectedStats?.comments ?? 0
              },
              {
                label: t('account.posts.metrics.replies'),
                value: selectedStats?.replies ?? 0
              },
              {
                label: t('account.posts.metrics.retweets'),
                value: selectedStats?.retweets ?? 0
              },
              {
                label: t('account.posts.metrics.engagement'),
                value: selectedStats?.engagementScore ?? 0
              }
            ]"
            :key="metric.label"
            class="grid gap-0.5 rounded-lg border border-border/75 bg-muted/20 p-3"
          >
            <div class="text-[11px] uppercase tracking-wider text-muted-foreground">
              {{ metric.label }}
            </div>
            <div class="text-lg font-semibold tabular-nums">
              <AnimatedNumber v-if="Number.isInteger(metric.value)" :value="metric.value" />
              <span v-else>{{ metric.value }}</span>
            </div>
          </div>
        </div>

        <div class="grid gap-0.5 rounded-lg border border-border/60 bg-muted/20 p-3">
          <div class="text-[11px] uppercase tracking-wider text-muted-foreground">
            {{ t('account.posts.metrics.likeRate') }}
          </div>
          <div class="text-lg font-semibold tabular-nums">
            {{
              `${Math.round((selectedStats?.likeRate ?? 0) * 100)}%`
            }}
          </div>
          <div
            v-if="analyticsLoading"
            class="flex items-center gap-1.5 text-[11px] text-muted-foreground"
          >
            <Loader2 class="h-3 w-3 animate-spin" />
            {{ t('account.posts.loadingAnalytics') }}
          </div>
        </div>

        <div class="h-px w-full bg-border/60" />

        <div class="grid gap-2">
          <Label for="managed-post-content" class="text-xs font-medium">
            {{ t('account.posts.form.content') }}
          </Label>
          <Textarea
            id="managed-post-content"
            v-model="editForm.content"
            :disabled="saving"
            rows="7"
            class="resize-none shadow-xs"
          />
          <div v-if="selectedPost.postType === 'post'" class="flex flex-wrap items-center gap-3">
            <label class="flex items-center gap-2 text-sm">
              <input v-model="editForm.markdown" type="checkbox" :disabled="saving" />{{ t('post.markdown.mode') }}
            </label>
            <span v-if="editForm.markdown" class="text-xs"
              :class="markdownBytes(editForm.content) > maxMarkdownBytes ? 'text-destructive' : 'text-muted-foreground'">
              {{ t('post.markdown.size',{used:markdownBytes(editForm.content),limit:maxMarkdownBytes}) }}
            </span>
          </div>
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <div class="grid gap-2">
            <Label class="text-xs font-medium">
              {{ t('account.posts.form.visibility') }}
            </Label>
            <Select v-model="editForm.visibility" :disabled="saving">
              <SelectTrigger class="h-9 rounded-md shadow-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem
                  v-for="option in visibilityOptions"
                  :key="option.value"
                  :value="option.value"
                >
                  {{ t(option.labelKey) }}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div class="grid gap-2">
            <Label class="text-xs font-medium">
              {{ t('account.posts.form.language') }}
            </Label>
            <Select v-model="editForm.language" :disabled="saving">
              <SelectTrigger class="h-9 rounded-md shadow-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem
                  v-for="option in languageOptions"
                  :key="option.value"
                  :value="option.value"
                >
                  {{ t(option.labelKey) }}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <fieldset v-if="selectedPost.media.length" class="grid gap-2">
          <legend class="mb-2 text-xs font-medium">{{ t('media.keepAttachments') }}</legend>
          <div v-for="(item, index) in selectedPost.media" :key="item.id" class="flex flex-wrap items-center gap-2">
            <label class="flex min-w-0 items-center gap-2 text-sm">
              <input
                type="checkbox"
                :checked="!removedMediaIds.has(item.id)"
                :disabled="saving"
                @change="updateAttachmentSelection(item.id, $event)"
              />
              <span class="break-all">{{ item.fileName || item.altText || t('media.attachmentNumber', { number: index + 1 }) }}</span>
            </label>
            <PrivateMediaDownload
              v-if="item.privateFileName !== undefined && !removedMediaIds.has(item.id)"
              :media-id="item.id"
              :file-name="item.privateFileName"
            />
          </div>
        </fieldset>
        <label v-if="isPublishingPrivateMedia" class="flex items-center gap-2 text-sm">
          <input v-model="removePrivateAttachments" type="checkbox" :disabled="saving" />
          {{ t('media.removePrivateToPublish') }}
        </label>

        <div class="grid gap-2">
          <Label for="managed-post-location" class="text-xs font-medium">
            {{ t('account.posts.form.location') }}
          </Label>
          <Input
            id="managed-post-location"
            v-model="editForm.location"
            :disabled="saving"
            class="h-9 shadow-xs"
            :placeholder="t('post.composer.locationPlaceholder')"
          />
        </div>

        <div class="grid gap-2">
          <Label for="managed-post-tags" class="text-xs font-medium">
            {{ t('account.posts.form.tags') }}
          </Label>
          <Input
            id="managed-post-tags"
            v-model="editForm.tags"
            :disabled="saving"
            class="h-9 shadow-xs"
            :placeholder="t('account.posts.form.tagsPlaceholder')"
          />
        </div>

        <div class="flex flex-wrap justify-between gap-2 border-t border-border/60 pt-4">
          <Button
            variant="outline"
            class="h-9 rounded-md shadow-xs"
            @click="openSelectedPost(selectedPost)"
          >
            <Eye class="h-3.5 w-3.5" />
            {{ t('account.posts.open') }}
          </Button>
          <div class="flex flex-wrap gap-2">
            <Button
              variant="destructive"
              class="h-9 rounded-md shadow-xs"
              @click="askDelete(selectedPost)"
            >
              <Trash2 class="h-3.5 w-3.5" />
              {{ t('common.delete') }}
            </Button>
            <Button
              class="h-9 rounded-md shadow-xs"
              :disabled="saving || !canSaveEdit"
              @click="saveSelectedPost"
            >
              <Loader2 v-if="saving" class="h-3.5 w-3.5 animate-spin" />
              <Pencil v-else class="h-3.5 w-3.5" />
              {{
                saving
                  ? t('common.processing')
                  : t('account.posts.save')
              }}
            </Button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
