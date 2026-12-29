<script setup lang="ts">
import { FileText, Loader2, RefreshCw, Search, Users, X } from 'lucide-vue-next';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import GroupPostCard from '@/components/GroupPostCard.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { canPublishGroupPost as canPublish } from '@/services/groups';
import type { Group } from '@/types/groups';
import type { GroupPostFeed } from '@/composables/useGroupPostFeed';

const { feed } = defineProps<{ feed: GroupPostFeed }>();
const emit = defineEmits<{
  compose: [group: Group];
  comment: [postId: number];
}>();

const {
  t, localePath, selectedGroupId, selectedType, groups, posts, total, hasNext, loading,
  loadingMore, error, pendingPostMutations, reportDialogOpen, reportReason, reportDescription,
  isSubmittingReport, typeOptions, reportReasons, currentUserId, selectedGroup, handleLoadMore,
  handleRefresh, handleLike, handlePin, handleDelete, handleShare, handleReport,
  submitGroupPostReport
} = feed;
</script>

<template>
  <div class="grid gap-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2 text-xs font-medium text-muted-foreground">
        <span class="tabular-nums">
          {{ t('groups.posts.total', { count: total }) }}
        </span>
        <span
          v-if="selectedGroup"
          class="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-foreground"
        >
          <Users class="size-3 text-primary" />
          {{ selectedGroup.name }}
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <Button
          v-if="selectedGroup && canPublish(selectedGroup)"
          size="sm"
          class="h-8 text-xs"
          :disabled="loading"
          @click="emit('compose', selectedGroup)"
        >
          {{ t('groups.posts.manualPublish') }}
        </Button>
        <Select v-model="selectedGroupId">
          <SelectTrigger class="h-8 w-full text-xs shadow-xs sm:w-[190px]">
            <SelectValue
              :placeholder="t('groups.posts.groupPlaceholder')"
            />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">
              {{ t('groups.posts.allGroups') }}
            </SelectItem>
            <SelectItem
              v-for="group in groups"
              :key="group.id"
              :value="String(group.id)"
            >
              {{ group.name }}
            </SelectItem>
          </SelectContent>
        </Select>

        <Select v-model="selectedType">
          <SelectTrigger class="h-8 w-full text-xs shadow-xs sm:w-[140px]">
            <SelectValue
              :placeholder="t('groups.posts.typePlaceholder')"
            />
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="option in typeOptions"
              :key="option.value"
              :value="option.value"
            >
              {{ t(option.labelKey) }}
            </SelectItem>
          </SelectContent>
        </Select>

        <Button
          variant="outline"
          size="icon"
          class="size-8"
          :aria-label="t('common.refresh')"
          :title="t('common.refresh')"
          :disabled="loading"
          @click="handleRefresh"
        >
          <RefreshCw
            :class="[
              'size-3.5',
              { 'animate-spin': loading }
            ]"
          />
        </Button>
      </div>
    </div>

    <slot name="composer" />

    <div v-if="loading" class="grid gap-3">
      <div
        v-for="index in 3"
        :key="index"
        class="grid gap-4 rounded-xl border border-border/60 bg-card p-4 shadow-none"
      >
        <div class="flex items-center gap-3">
          <Skeleton class="h-10 w-10 rounded-full" />
          <div class="flex-1 grid gap-2">
            <Skeleton class="h-4 w-32" />
            <Skeleton class="h-3 w-48" />
          </div>
        </div>
        <Skeleton class="h-20 w-full" />
      </div>
    </div>

    <AppEmptyState
      v-else-if="error"
      :icon="Search"
      :title="t('groups.posts.loadFailed')"
      :description="error"
    >
      <Button
        variant="outline"
        class="h-9 rounded-md shadow-xs"
        @click="handleRefresh"
      >
        <RefreshCw class="h-3.5 w-3.5" />
        {{ t('common.refresh') }}
      </Button>
    </AppEmptyState>

    <AppEmptyState
      v-else-if="groups.length === 0"
      :icon="Users"
      :title="t('groups.posts.noGroupsTitle')"
      :description="t('groups.posts.noGroupsDescription')"
    >
      <Button variant="outline" size="sm" as-child>
        <NuxtLink :to="localePath('/groups/discover')">
          {{ t('groups.tabs.discover') }}
        </NuxtLink>
      </Button>
    </AppEmptyState>

    <AppEmptyState
      v-else-if="posts.length === 0"
      :icon="FileText"
      :title="t('groups.posts.emptyTitle')"
      :description="t('groups.posts.emptyDescription')"
    />

    <div v-else class="grid gap-3">
      <GroupPostCard
        v-for="post in posts"
        :key="`${post.group?.id ?? 'group'}-${post.id}`"
        :post="post"
        :can-manage="!!post.group?.canManage"
        :can-vote="groups.some(group => group.id === post.groupId && canPublish(group))"
        :is-author="post.author.id === currentUserId"
        :mutation-pending="pendingPostMutations.has(post.id)"
        @like="handleLike"
        @pin="id => handlePin(id, true)"
        @unpin="id => handlePin(id, false)"
        @delete="handleDelete"
        @comment="emit('comment', $event)"
        @report="handleReport"
        @share="handleShare"
      />

      <div v-if="hasNext" class="flex justify-center pt-1">
        <Button
          variant="outline"
          class="h-9 rounded-md shadow-xs"
          :disabled="loadingMore"
          @click="handleLoadMore"
        >
          <Loader2
            v-if="loadingMore"
            class="h-3.5 w-3.5 animate-spin"
          />
          {{ t('common.loadMore') }}
        </Button>
      </div>
    </div>

    <slot name="discussion" />

    <Dialog v-model:open="reportDialogOpen">
      <DialogContent
        class="overflow-hidden rounded-xl border-border/60 p-0 sm:max-w-md"
      >
        <DialogHeader
          class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
        >
          <DialogTitle
            class="flex items-center gap-2 text-base font-semibold tracking-tight"
          >
            <span
              class="flex h-7 w-7 items-center justify-center rounded-md bg-rose-500/10 text-rose-600 dark:text-rose-400"
            >
              <X class="h-4 w-4" />
            </span>
            {{ t('post.report.title') }}
          </DialogTitle>
          <p class="pl-9 text-xs text-muted-foreground">
            {{ t('post.report.description') }}
          </p>
        </DialogHeader>

        <div class="grid gap-4 px-5 py-4">
          <div class="grid gap-1.5">
            <Label
              for="group-post-report-reason"
              class="text-xs font-medium"
            >
              {{ t('post.report.reasonLabel') }}
            </Label>
            <Select v-model="reportReason">
              <SelectTrigger
                id="group-post-report-reason"
                class="h-9 w-full shadow-xs"
              >
                <SelectValue
                  :placeholder="t('post.report.reasonPlaceholder')"
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem
                  v-for="reason in reportReasons"
                  :key="reason"
                  :value="reason"
                >
                  {{ t(`moderation.filters.reasons.${reason}`) }}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div class="grid gap-1.5">
            <Label
              for="group-post-report-description"
              class="text-xs font-medium"
            >
              {{ t('post.report.descriptionLabel') }}
            </Label>
            <Textarea
              id="group-post-report-description"
              v-model="reportDescription"
              :placeholder="t('post.report.descriptionPlaceholder')"
              class="min-h-24 resize-none shadow-xs"
              maxlength="1000"
            />
            <p class="text-[11px] text-muted-foreground">
              {{
                t('post.report.descriptionHint', {
                  count: reportDescription.length
                })
              }}
            </p>
          </div>
        </div>

        <DialogFooter
          class="flex flex-col-reverse gap-2 border-t border-border/60 bg-background/60 px-5 py-3 backdrop-blur sm:flex-row sm:justify-end"
        >
          <Button
            variant="outline"
            class="h-9 rounded-md shadow-xs"
            :disabled="isSubmittingReport"
            @click="reportDialogOpen = false"
          >
            <X class="h-3.5 w-3.5" />
            {{ t('common.cancel') }}
          </Button>
          <Button
            variant="destructive"
            class="h-9 rounded-md shadow-xs"
            :disabled="isSubmittingReport"
            @click="submitGroupPostReport"
          >
            <Loader2
              v-if="isSubmittingReport"
              class="h-3.5 w-3.5 animate-spin"
            />
            {{
              isSubmittingReport
                ? t('post.report.submitting')
                : t('post.report.submit')
            }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
