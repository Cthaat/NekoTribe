<!--
  文件职责：全局搜索结果分页展示组件，负责按实体类型分段渲染关键词高亮命中条目并维护双向游标分页栈。
  核心流程：校验规范化后的查询词 -> 通过同步 watcher 发起带 AbortController 的分页查询 -> 将响应按 searchKinds 拆分为带高亮片段和路由链接的区块。
  上下游交互：父页面以查询词和登录身份作为组件 key（切词或切号时重置本组件），本组件仅在内部维护游标栈并调用 global-search API。
-->
<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { NuxtLink } from '#components';
import { Search } from 'lucide-vue-next';
import { getSearchResults, normalizeSearchTerm, searchHitPath, searchKinds, searchLabelParts } from '@/api/v2/global-search';
import type { SearchResults } from '@/api/v2/global-search';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';

const props = defineProps<{ query: string }>();
const app = useNuxtApp();
const { t } = useAppLocale();
const localePath = useLocalePath();
/** 规范化后的有效搜索词；过短或全空白时为空字符串并展示长度提示空态 */
const term = computed(() => normalizeSearchTerm(props.query));

// The parent keys this view by query and signed-in identity. Cursors stay in this view.
/** 历史页游标栈：索引对应页码，第 0 页固定为 null，支持上一页回溯复用已获取游标 */
const cursors = ref<(string | null)[]>([null]);
const currentPage = ref(0);
/** 手动递增触发重试 watcher 重新拉取当前页 */
const retry = ref(0);
const result = shallowRef<SearchResults | null>(null);
const failed = ref(false);
/** 按预设实体顺序组装非空结果分段，并为每条命中预计算高亮文本切片与目标路由 */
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

/**
 * 监听页码切换与重试信号拉取搜索结果。
 * 使用 flush: 'sync' 立即进入加载态，并通过 AbortController 在重新触发或卸载时取消在途请求，避免过期响应回写。
 */
watch([currentPage, retry], async ([index], _, onCleanup) => {
  const request = new AbortController();
  onCleanup(() => request.abort());
  result.value = null;
  failed.value = false;
  if (!term.value) return;
  try {
    // 显式在 Nuxt 上下文中调用 API，确保拦截器/cookie/runtimeConfig 始终可用
    const page = await app.runWithContext(() =>
      getSearchResults(props.query, cursors.value[index] ?? null, request.signal)
    );
    if (!request.signal.aborted) result.value = page;
  } catch {
    if (!request.signal.aborted) failed.value = true;
  }
}, { immediate: true, flush: 'sync' });

/** 前进至下一页：将当前页返回的 nextCursor 覆盖写入游标栈下一槽位并递增页码 */
function nextPage() {
  const cursor = result.value?.nextCursor;
  if (!cursor) return;
  cursors.value.splice(currentPage.value + 1, Infinity, cursor);
  currentPage.value++;
}
</script>

<template>
  <div class="space-y-3">
    <AppEmptyState v-if="!term" :title="t('globalSearch.queryLength')" :icon="Search" />
    <div v-else-if="failed" class="space-y-3 rounded-[20px] bg-card p-6 text-center">
      <p role="alert" class="text-sm">{{ t('globalSearch.resultsFailed') }}</p>
      <Button variant="secondary" @click="retry++">{{ t('common.retry') }}</Button>
    </div>
    <div v-else-if="!result" role="status" class="space-y-3 rounded-[20px] bg-card p-4">
      <span class="sr-only">{{ t('common.loading') }}</span>
      <Skeleton v-for="n in 3" :key="n" class="h-5 w-2/3" />
    </div>
    <AppEmptyState v-else-if="!sections.length" :title="t('globalSearch.noResults')" :icon="Search" />
    <!-- 按实体分类渲染命中区块与关键词高亮片段 -->
    <section v-for="section in sections" :key="section.kind" class="rounded-[20px] bg-card px-4 py-3">
      <h2 class="mb-2 text-sm font-semibold">
        {{ t('globalSearch.sections.' + section.kind) }}
        <span class="text-muted-foreground tabular-nums">{{ section.count }}</span>
      </h2>
      <ul class="divide-y divide-border">
        <li v-for="row in section.rows" :key="row.id" class="break-words py-2 text-sm">
          <component :is="row.path ? NuxtLink : 'span'"
            :to="row.path ? localePath(row.path) : undefined" :class="{ 'hover:underline': row.path }">
            <component :is="part.matched ? 'mark' : 'span'" v-for="(part, i) in row.parts" :key="i"
              :class="{ 'bg-[var(--primary-soft)] text-foreground': part.matched }">{{ part.text }}</component>
          </component>
        </li>
      </ul>
    </section>
    <!-- 基于游标栈的上下页导航 -->
    <nav v-if="currentPage || result?.nextCursor" :aria-label="t('globalSearch.allResults')" class="flex justify-center gap-2">
      <Button v-if="currentPage" variant="secondary" @click="currentPage--">{{ t('common.prev') }}</Button>
      <Button v-if="result?.nextCursor" variant="secondary" @click="nextPage">{{ t('common.next') }}</Button>
    </nav>
  </div>
</template>
