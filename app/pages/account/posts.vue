<script setup lang="ts">
import {
  Eye, FileText, Heart, Inbox, Loader2, MessageCircle, Plus, RefreshCw, Repeat, Search,
  Sparkles, Trash2
} from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import { Input } from '@/components/ui/input';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue
} from '@/components/ui/select';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow
} from '@/components/ui/table';
import { useAccountPostManager } from '@/composables/useAccountPostManager';
import ManagedPostEditor from '@/components/account/ManagedPostEditor.vue';

const manager = useAccountPostManager();
const {
  t, locale, posts, selectedPost, loading, deleting, page, total, hasNext, pageSize, search,
  sort, visibilityFilter, deleteDialogOpen, visibilityOptions, filteredPosts, pageSummary,
  selectPost, loadPosts, submitSearch, confirmDelete, createPost
} = manager;

const PILL_BASE =
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium';

function visibilityPillClass(value: string): string {
  switch (value) {
    case 'public':
      return `${PILL_BASE} border-sky-200/60 bg-sky-100/60 text-sky-700 dark:border-sky-900/40 dark:bg-sky-950/40 dark:text-sky-300`;
    case 'followers':
      return `${PILL_BASE} border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300`;
    case 'mentioned':
      return `${PILL_BASE} border-violet-200/60 bg-violet-100/60 text-violet-700 dark:border-violet-900/40 dark:bg-violet-950/40 dark:text-violet-300`;
    case 'private':
      return `${PILL_BASE} border-amber-200/60 bg-amber-100/60 text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300`;
    default:
      return `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
  }
}

function visibilityLabel(value: string): string {
  const option = visibilityOptions.find(
    item => item.value === value
  );
  return option ? t(option.labelKey) : value;
}

function formatDate(value: string): string {
  if (!value) return '-';
  return new Date(value).toLocaleString(locale.value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}
</script>

<template>
  <div class="grid gap-4">
    <section
      class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header
        class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
      >
        <div class="flex items-start gap-3">
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
          >
            <FileText class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h2 class="text-lg font-semibold tracking-tight">
              {{ t('account.posts.title') }}
            </h2>
            <p class="text-xs text-muted-foreground">
              {{ t('account.posts.description') }}
            </p>
          </div>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button
            variant="outline"
            class="h-9 rounded-md shadow-xs"
            :disabled="loading"
            @click="loadPosts(true)"
          >
            <Loader2 v-if="loading" class="h-3.5 w-3.5 animate-spin" />
            <RefreshCw v-else class="h-3.5 w-3.5" />
            {{ t('common.refresh') }}
          </Button>
          <Button class="h-9 rounded-md shadow-xs" @click="createPost">
            <Plus class="h-3.5 w-3.5" />
            {{ t('account.posts.create') }}
          </Button>
        </div>
      </header>
    </section>

    <section class="grid gap-3 sm:grid-cols-2 md:grid-cols-4">
      <article
        class="grid gap-1.5 rounded-xl border border-border/60 bg-card p-4 shadow-none"
      >
        <div class="text-[11px] uppercase tracking-wider text-muted-foreground">
          {{ t('account.posts.stats.total') }}
        </div>
        <div class="text-2xl font-semibold tabular-nums">
          {{ pageSummary.totalPosts }}
        </div>
      </article>
      <article
        class="grid gap-1.5 rounded-xl border border-border/60 bg-card p-4 shadow-none"
      >
        <div class="text-[11px] uppercase tracking-wider text-muted-foreground">
          {{ t('account.posts.stats.visible') }}
        </div>
        <div class="text-2xl font-semibold tabular-nums">
          {{ pageSummary.visiblePosts }}
        </div>
      </article>
      <article
        class="grid gap-1.5 rounded-xl border border-border/60 bg-card p-4 shadow-none"
      >
        <div class="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-muted-foreground">
          <Eye class="h-3 w-3" />
          {{ t('account.posts.stats.views') }}
        </div>
        <div class="text-2xl font-semibold tabular-nums">
          {{ pageSummary.views }}
        </div>
      </article>
      <article
        class="grid gap-1.5 rounded-xl border border-border/60 bg-card p-4 shadow-none"
      >
        <div class="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-muted-foreground">
          <Sparkles class="h-3 w-3" />
          {{ t('account.posts.stats.interactions') }}
        </div>
        <div class="text-2xl font-semibold tabular-nums">
          {{ pageSummary.interactions }}
        </div>
      </article>
    </section>

    <section
      class="grid gap-3 rounded-xl border border-border/60 bg-card p-4 shadow-none lg:grid-cols-[minmax(0,1fr)_200px_180px_120px]"
    >
      <div class="relative">
        <Search
          class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          v-model="search"
          class="h-9 pl-9 shadow-xs"
          :placeholder="t('account.posts.searchPlaceholder')"
          @keyup.enter="submitSearch"
        />
      </div>
      <Select v-model="sort" @update:model-value="loadPosts(true)">
        <SelectTrigger class="h-9 w-full rounded-md shadow-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="newest">
            {{ t('account.posts.sort.newest') }}
          </SelectItem>
          <SelectItem value="oldest">
            {{ t('account.posts.sort.oldest') }}
          </SelectItem>
          <SelectItem value="popular">
            {{ t('account.posts.sort.popular') }}
          </SelectItem>
        </SelectContent>
      </Select>
      <Select v-model="visibilityFilter">
        <SelectTrigger class="h-9 w-full rounded-md shadow-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">
            {{ t('account.posts.visibility.all') }}
          </SelectItem>
          <SelectItem
            v-for="option in visibilityOptions"
            :key="option.value"
            :value="option.value"
          >
            {{ t(option.labelKey) }}
          </SelectItem>
        </SelectContent>
      </Select>
      <Button
        variant="secondary"
        class="h-9 rounded-md shadow-xs"
        @click="submitSearch"
      >
        {{ t('common.search') }}
      </Button>
    </section>

    <div
      class="grid min-h-[620px] gap-4 xl:grid-cols-[minmax(0,1fr)_28rem]"
    >
      <section
        class="grid min-w-0 overflow-hidden rounded-xl border border-border/60 bg-card shadow-none"
      >
        <header
          class="flex items-center justify-between gap-3 border-b border-border/60 bg-background/60 px-4 py-3 backdrop-blur"
        >
          <h3 class="text-sm font-semibold tracking-tight">
            {{
              t('account.posts.listTitle', {
                count: filteredPosts.length
              })
            }}
          </h3>
          <span
            :class="[
              PILL_BASE,
              'border-border/60 bg-muted/40 text-muted-foreground'
            ]"
          >
            {{ t('common.pagination', {
              page,
              totalPages: Math.max(1, Math.ceil(total / pageSize)),
              total
            }) }}
          </span>
        </header>

        <div class="p-3">
          <div
            v-if="loading && posts.length === 0"
            class="grid gap-3"
          >
            <Skeleton
              v-for="index in 4"
              :key="index"
              class="h-36 rounded-lg"
            />
          </div>

          <AppEmptyState
            v-else-if="filteredPosts.length === 0"
            :icon="Inbox"
            :title="t('account.posts.emptyTitle')"
            :description="t('account.posts.emptyDescription')"
            class="min-h-[360px]"
          >
            <Button
              class="h-9 rounded-md shadow-xs"
              @click="createPost"
            >
              <Plus class="h-3.5 w-3.5" />
              {{ t('account.posts.create') }}
            </Button>
          </AppEmptyState>

          <ScrollArea v-else class="h-[min(640px,calc(100dvh-16rem))] rounded-md">
            <div class="pr-3">
              <Table class="min-w-[760px]">
                <TableHeader>
                  <TableRow class="border-border/60 bg-muted/20 hover:bg-muted/30">
                    <TableHead class="h-9 w-[42%] text-[11px] uppercase tracking-wider text-muted-foreground">
                      {{ t('account.posts.table.post') }}
                    </TableHead>
                    <TableHead class="h-9 text-[11px] uppercase tracking-wider text-muted-foreground">
                      {{ t('account.posts.form.visibility') }}
                    </TableHead>
                    <TableHead class="h-9 text-[11px] uppercase tracking-wider text-muted-foreground">
                      {{ t('account.posts.table.createdAt') }}
                    </TableHead>
                    <TableHead class="h-9 text-right text-[11px] uppercase tracking-wider text-muted-foreground">
                      {{ t('account.posts.table.metrics') }}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow
                    v-for="post in filteredPosts"
                    :key="post.id"
                    role="button"
                    tabindex="0"
                    class="cursor-pointer border-border/60 align-top transition-colors hover:bg-muted/30"
                    :class="
                      selectedPost?.id === post.id
                        ? 'bg-primary/5'
                        : ''
                    "
                    :data-state="
                      selectedPost?.id === post.id
                        ? 'selected'
                        : undefined
                    "
                    @click="selectPost(post)"
                    @keyup.enter="selectPost(post)"
                    @keyup.space="selectPost(post)"
                  >
                    <TableCell>
                      <div class="flex items-start gap-3">
                        <div
                          v-if="post.media[0]?.thumbnailUrl"
                          class="hidden h-16 w-20 shrink-0 overflow-hidden rounded-md border border-border/60 bg-muted sm:block"
                        >
                          <img
                            :src="post.media[0]?.thumbnailUrl || ''"
                            :alt="t('post.media.thumbnailAlt')"
                            class="h-full w-full object-cover"
                          />
                        </div>
                        <div class="min-w-0">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span
                              :class="[
                                PILL_BASE,
                                'border-border/60 bg-muted/40 text-muted-foreground'
                              ]"
                            >
                              {{ post.postType }}
                            </span>
                            <span class="font-mono text-[11px] text-muted-foreground">
                              #{{ post.id }}
                            </span>
                          </div>
                          <p class="mt-2 line-clamp-2 text-sm leading-relaxed">
                            {{
                              post.content ||
                              t('account.posts.emptyContent')
                            }}
                          </p>
                          <div
                            v-if="post.tags.length > 0"
                            class="mt-2 flex flex-wrap gap-1"
                          >
                            <span
                              v-for="tag in post.tags"
                              :key="tag"
                              :class="[
                                PILL_BASE,
                                'border-primary/20 bg-primary/5 text-primary'
                              ]"
                            >
                              #{{ tag }}
                            </span>
                          </div>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <span :class="visibilityPillClass(post.visibility)">
                        {{ visibilityLabel(post.visibility) }}
                      </span>
                    </TableCell>
                    <TableCell class="font-mono text-xs tabular-nums text-muted-foreground">
                      {{ formatDate(post.createdAt) }}
                    </TableCell>
                    <TableCell>
                      <div
                        class="grid min-w-44 grid-cols-2 gap-2 text-xs text-muted-foreground"
                      >
                        <span class="flex items-center gap-1 tabular-nums">
                          <Eye class="h-3.5 w-3.5" />
                          {{ post.counts.views }}
                        </span>
                        <span class="flex items-center gap-1 tabular-nums">
                          <Heart class="h-3.5 w-3.5" />
                          {{ post.counts.likes }}
                        </span>
                        <span class="flex items-center gap-1 tabular-nums">
                          <MessageCircle class="h-3.5 w-3.5" />
                          {{
                            post.counts.comments + post.counts.replies
                          }}
                        </span>
                        <span class="flex items-center gap-1 tabular-nums">
                          <Repeat class="h-3.5 w-3.5" />
                          {{ post.counts.retweets }}
                        </span>
                      </div>
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>

              <div v-if="hasNext" class="flex justify-center pt-4">
                <Button
                  variant="outline"
                  class="h-9 rounded-md shadow-xs"
                  :disabled="loading"
                  @click="loadPosts(false)"
                >
                  <Loader2 v-if="loading" class="h-3.5 w-3.5 animate-spin" />
                  {{ loading ? t('common.loading') : t('common.loadMore') }}
                </Button>
              </div>
            </div>
          </ScrollArea>
        </div>
      </section>

      <ManagedPostEditor :manager="manager" />
    </div>

    <Dialog
      :open="deleteDialogOpen"
      @update:open="deleteDialogOpen = $event"
    >
      <DialogContent
        class="max-w-md overflow-hidden rounded-xl border-border/60 p-0"
      >
        <DialogHeader
          class="border-b border-border/60 bg-background/60 px-5 py-4 backdrop-blur"
        >
          <DialogTitle
            class="flex items-center gap-2 text-base font-semibold tracking-tight"
          >
            <span
              class="flex h-7 w-7 items-center justify-center rounded-md bg-rose-500/10 text-rose-600 dark:text-rose-400"
            >
              <Trash2 class="h-3.5 w-3.5" />
            </span>
            {{ t('post.delete.title') }}
          </DialogTitle>
          <DialogDescription class="text-xs">
            {{ t('post.delete.description') }}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter
          class="flex-col gap-2 border-t border-border/60 bg-muted/20 px-5 py-3 sm:flex-row"
        >
          <Button
            variant="outline"
            class="h-9 w-full rounded-md shadow-xs sm:w-auto"
            @click="deleteDialogOpen = false"
          >
            {{ t('common.cancel') }}
          </Button>
          <Button
            variant="destructive"
            class="h-9 w-full rounded-md shadow-xs sm:w-auto"
            :disabled="deleting"
            @click="confirmDelete"
          >
            <Loader2 v-if="deleting" class="h-3.5 w-3.5 animate-spin" />
            {{
              deleting ? t('common.processing') : t('common.delete')
            }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
