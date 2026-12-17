<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { NuxtLink } from '#components';
import { Search } from 'lucide-vue-next';
import { getSearchResults, normalizeSearchTerm, resolveGroupSearchPath, searchHitPath, searchKinds, searchLabelParts } from '@/api/v2/global-search';
import type { SearchResults } from '@/api/v2/global-search';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';

const props = defineProps<{ query: string }>();
const app = useNuxtApp();
const { t } = useAppLocale();
const localePath = useLocalePath();
const term = computed(() => normalizeSearchTerm(props.query));

// The parent keys this view by query and signed-in identity. Cursors stay in this view.
const cursors = ref<(string | null)[]>([null]);
const currentPage = ref(0);
const retry = ref(0);
const result = shallowRef<SearchResults | null>(null);
const failed = ref(false);
const sections = computed(() => {
  const page = result.value;
  if (!page) return [];
  return searchKinds.filter(kind => page.sections[kind].length).map(kind => ({
    kind, count: page.counts[kind],
    rows: page.sections[kind].map(hit => ({
      id: hit.id, parts: searchLabelParts(hit), path: searchHitPath(kind, hit.id)
    }))
  }));
});

watch([currentPage, retry], async ([index], _, onCleanup) => {
  const request = new AbortController();
  onCleanup(() => request.abort());
  result.value = null;
  failed.value = false;
  if (!term.value) return;
  try {
    const page = await app.runWithContext(() =>
      getSearchResults(props.query, cursors.value[index] ?? null, request.signal)
    );
    if (!request.signal.aborted) result.value = page;
  } catch {
    if (!request.signal.aborted) failed.value = true;
  }
}, { immediate: true, flush: 'sync' });

function nextPage() {
  const cursor = result.value?.nextCursor;
  if (!cursor) return;
  cursors.value.splice(currentPage.value + 1, Infinity, cursor);
  currentPage.value++;
}

async function openGroupHit(groupId: string) {
  const path = await app.runWithContext(() => resolveGroupSearchPath(groupId));
  if (path) await navigateTo(localePath(path));
}
</script>

<template>
  <div class="space-y-3">
    <AppEmptyState v-if="!term" :title="t('globalSearch.queryLength')" :icon="Search" />
    <div v-else-if="failed" class="space-y-3 rounded-xl border bg-card p-6 text-center shadow-[var(--card-surface-shadow)]">
      <p role="alert" class="text-sm">{{ t('globalSearch.resultsFailed') }}</p>
      <Button variant="secondary" @click="retry++">{{ t('common.retry') }}</Button>
    </div>
    <div v-else-if="!result" role="status" class="space-y-3 rounded-xl border bg-card p-4 shadow-[var(--card-surface-shadow)]">
      <span class="sr-only">{{ t('common.loading') }}</span>
      <Skeleton v-for="n in 3" :key="n" class="h-5 w-2/3" />
    </div>
    <AppEmptyState v-else-if="!sections.length" :title="t('globalSearch.noResults')" :icon="Search" />
    <section v-for="section in sections" :key="section.kind" class="rounded-xl border bg-card px-4 py-3 shadow-[var(--card-surface-shadow)]">
      <h2 class="mb-2 text-sm font-semibold">
        {{ t('globalSearch.sections.' + section.kind) }}
        <span class="text-muted-foreground tabular-nums">{{ section.count }}</span>
      </h2>
      <ul class="divide-y divide-border">
        <li v-for="row in section.rows" :key="row.id" class="break-words py-2 text-sm">
          <button
            v-if="section.kind === 'groups' && !row.path"
            type="button"
            class="text-left hover:underline"
            @click="openGroupHit(row.id)"
          >
            <component :is="part.matched ? 'mark' : 'span'" v-for="(part, i) in row.parts" :key="i"
              :class="{ 'bg-[var(--primary-soft)] text-foreground': part.matched }">{{ part.text }}</component>
          </button>
          <component v-else :is="row.path ? NuxtLink : 'span'"
            :to="row.path ? localePath(row.path) : undefined" :class="{ 'hover:underline': row.path }">
            <component :is="part.matched ? 'mark' : 'span'" v-for="(part, i) in row.parts" :key="i"
              :class="{ 'bg-[var(--primary-soft)] text-foreground': part.matched }">{{ part.text }}</component>
          </component>
        </li>
      </ul>
    </section>
    <nav v-if="currentPage || result?.nextCursor" :aria-label="t('globalSearch.allResults')" class="flex justify-center gap-2">
      <Button v-if="currentPage" variant="secondary" @click="currentPage--">{{ t('common.prev') }}</Button>
      <Button v-if="result?.nextCursor" variant="secondary" @click="nextPage">{{ t('common.next') }}</Button>
    </nav>
  </div>
</template>
