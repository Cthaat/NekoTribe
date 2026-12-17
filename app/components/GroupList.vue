<!--
  群组网格列表容器组件（GroupList）
  职责：展示群组数量统计、刷新与创建工具栏，协调首次加载骨架屏、空态引导、群组卡片网格及底部分页加载按钮。
  上游/下游：接收父页面传入的 groups / loading / hasNext 状态，透传 GroupCard 的 join / leave / view-detail / settings 事件及列表级 refresh / load-more / create 事件。
  关键不变量：骨架屏仅在 loading 且列表为空时渲染，避免加载更多时闪白替换已有卡片；刷新按钮附带 1000ms 防连点旋转冷却。
-->
<script setup lang="ts">
import { ref } from 'vue';
import { RefreshCw } from 'lucide-vue-next';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import GroupCard from './GroupCard.vue';
import type { Group } from './GroupCard.vue';

defineProps<{
  groups: Group[];
  loading?: boolean;
  showCreateButton?: boolean;
  hasNext?: boolean;
}>();

const emit = defineEmits<{
  (e: 'join', id: number): void;
  (e: 'leave', id: number): void;
  (e: 'view-detail', group: Group): void;
  (e: 'settings', id: number): void;
  (e: 'refresh'): void;
  (e: 'load-more'): void;
  (e: 'create'): void;
}>();

// 刷新按钮冷却标记，防止用户高频连点并驱动图标旋转反馈
const isRefreshing = ref(false);
const { t } = useAppLocale();

// 触发父级刷新并保持 1 秒防抖冷却期
const handleRefresh = async () => {
  isRefreshing.value = true;
  emit('refresh');
  setTimeout(() => {
    isRefreshing.value = false;
  }, 1000);
};

// 透传子卡片的成员与管理交互事件给父级页面处理
const handleJoin = (id: number) => emit('join', id);
const handleLeave = (id: number) => emit('leave', id);
const handleViewDetail = (group: Group) => emit('view-detail', group);
const handleSettings = (id: number) => emit('settings', id);
</script>

<template>
  <div class="space-y-4">
    <!-- 列表顶部工具栏：当前已加载数量统计、刷新按钮与可选新建群组按钮 -->
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div class="text-sm text-muted-foreground">
        <span class="tabular-nums font-medium text-foreground">
          {{ t('groups.list.count', { count: groups.length }) }}
        </span>
      </div>
      <div class="flex items-center gap-2">
        <Button
          variant="secondary"
          size="icon"
          class="size-9"
          :aria-label="t('common.refresh')"
          :title="t('common.refresh')"
          :disabled="isRefreshing"
          @click="handleRefresh"
        >
          <RefreshCw
            :class="['h-4 w-4', { 'animate-spin': isRefreshing }]"
          />
        </Button>
        <Button
          v-if="showCreateButton"
            class="rounded-full px-4 font-semibold"
          @click="emit('create')"
        >
          {{ t('groups.actions.create') }}
        </Button>
      </div>
    </div>

    <!-- 列表主体三态切换（首次骨架屏 / 空态引导 / 卡片网格），通过 MotionSkeletonSwap 平滑过渡 -->
    <MotionSkeletonSwap>
    <div
      aria-busy="true" v-if="loading && !groups.length"
      class="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-3"
    >
      <div v-for="i in 6" :key="i" class="bento-card space-y-3 p-4">
        <Skeleton class="ml-auto h-5 w-16 rounded-full" />
        <div class="flex items-center gap-3"><Skeleton class="size-12 rounded-xl" /><Skeleton class="h-4 w-1/2" /></div>
        <Skeleton class="h-3 w-4/5" /><Skeleton class="h-3 w-2/3" />
        <Skeleton class="mt-4 h-8 w-full rounded-full" />
      </div>
    </div>

    <AppEmptyState
      v-else-if="groups.length === 0"
      :title="t('groups.empty.title')"
      :description="t('groups.empty.description')"
      class="max-w-none py-16"
    >
      <div class="flex flex-col gap-2 sm:flex-row">
        <Button variant="ghost" size="sm" class="rounded-full bg-secondary" @click="handleRefresh">
          {{ t('groups.actions.refreshList') }}
        </Button>
        <Button
          v-if="showCreateButton"
          size="sm"
          class="rounded-full font-semibold"
          @click="emit('create')"
        >
          {{ t('groups.actions.create') }}
        </Button>
      </div>
    </AppEmptyState>

    <div
      v-else
      class="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-3"
    >
      <GroupCard
        v-for="group in groups"
        :key="group.id"
        :group="group"
        @join="handleJoin"
        @leave="handleLeave"
        @view-detail="handleViewDetail"
        @settings="handleSettings"
      />
    </div>

    </MotionSkeletonSwap>
    <!-- 仅在已有数据且服务端明确未结束分页（hasNext !== false）时展示加载更多 -->
    <div
      v-if="groups.length > 0 && hasNext !== false"
      class="flex justify-center pt-2"
    >
      <Button variant="ghost" size="sm" class="rounded-full bg-card px-5 shadow-[0_1px_3px_rgba(15,23,42,0.03)] dark:shadow-none" @click="emit('load-more')">
        {{ t('common.loadMore') }}
      </Button>
    </div>
  </div>
</template>
