<!--
  内容审核队列多维筛选条组件（ModerationFilters）。
  提供关键词搜索、审核状态、优先级、举报原因、时间范围及排序方式 6 个筛选控件，
  通过 v-model 双向同步 ModerationFiltersData，并在存在活动筛选条件时渲染可单独清除的条件标签与重置按钮。
-->
<script setup lang="ts">
import { ref, watch, computed } from 'vue';
import { Search, X } from 'lucide-vue-next';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';

/** 下拉选项通用结构：值与本地化文案键 */
interface SelectOption {
  value: string;
  labelKey: string;
}

/** 审核列表筛选条件集合，通过 v-model 与上游审核页同步 */
export interface ModerationFiltersData {
  search: string;
  status: string;
  priority: string;
  reportReason: string;
  dateRange: string;
  sortBy: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: ModerationFiltersData;
  }>(),
  {
    modelValue: () => ({
      search: '',
      status: 'all',
      priority: 'all',
      reportReason: 'all',
      dateRange: 'all',
      sortBy: 'newest'
    })
  }
);

const emit = defineEmits<{
  (
    e: 'update:modelValue',
    value: ModerationFiltersData
  ): void;
  (e: 'reset'): void;
}>();

const { t } = useAppLocale();

// 本地筛选副本，兼容子控件即时更新并在外部 modelValue 变化时保持同步
const localFilters = ref({ ...props.modelValue });

watch(
  () => props.modelValue,
  newVal => {
    localFilters.value = { ...newVal };
  },
  { deep: true }
);

/** 以下更新函数在修改单个筛选维度时做空值兜底归一化，并以新对象引用派发 update:modelValue */
const updateSearch = (value: string | number) => {
  localFilters.value.search = String(value);
  emit('update:modelValue', { ...localFilters.value });
};

const updateStatus = (value: unknown) => {
  localFilters.value.status = value ? String(value) : 'all';
  emit('update:modelValue', { ...localFilters.value });
};

const updatePriority = (value: unknown) => {
  localFilters.value.priority = value ? String(value) : 'all';
  emit('update:modelValue', { ...localFilters.value });
};

const updateReportReason = (value: unknown) => {
  localFilters.value.reportReason = value
    ? String(value)
    : 'all';
  emit('update:modelValue', { ...localFilters.value });
};

const updateDateRange = (value: unknown) => {
  localFilters.value.dateRange = value
    ? String(value)
    : 'all';
  emit('update:modelValue', { ...localFilters.value });
};

const updateSortBy = (value: unknown) => {
  localFilters.value.sortBy = value
    ? String(value)
    : 'newest';
  emit('update:modelValue', { ...localFilters.value });
};

/** 一键清空全部筛选与排序至初始默认值，并通知父组件执行重置回调 */
const resetFilters = () => {
  localFilters.value = {
    search: '',
    status: 'all',
    priority: 'all',
    reportReason: 'all',
    dateRange: 'all',
    sortBy: 'newest'
  };
  emit('update:modelValue', { ...localFilters.value });
  emit('reset');
};

/** 判断除排序外是否至少存在一项非默认的活动筛选条件 */
const hasActiveFilters = computed(
  () =>
    localFilters.value.search !== '' ||
    localFilters.value.status !== 'all' ||
    localFilters.value.priority !== 'all' ||
    localFilters.value.reportReason !== 'all' ||
    localFilters.value.dateRange !== 'all'
);

/** 状态、举报原因、时间范围及排序下拉菜单的静态选项表 */
const statusOptions: SelectOption[] = [
  { value: 'all', labelKey: 'moderation.status.all' },
  { value: 'pending', labelKey: 'moderation.status.pending' },
  { value: 'approved', labelKey: 'moderation.status.approved' },
  { value: 'rejected', labelKey: 'moderation.status.rejected' },
  { value: 'flagged', labelKey: 'moderation.status.flagged' },
  { value: 'removed', labelKey: 'moderation.status.removed' },
  { value: 'restored', labelKey: 'moderation.status.restored' }
];

const reportReasonOptions: SelectOption[] = [
  { value: 'all', labelKey: 'moderation.filters.reasons.all' },
  { value: 'spam', labelKey: 'moderation.filters.reasons.spam' },
  {
    value: 'harassment',
    labelKey: 'moderation.filters.reasons.harassment'
  },
  { value: 'hate', labelKey: 'moderation.filters.reasons.hate' },
  {
    value: 'violence',
    labelKey: 'moderation.filters.reasons.violence'
  },
  { value: 'adult', labelKey: 'moderation.filters.reasons.adult' },
  {
    value: 'misinformation',
    labelKey: 'moderation.filters.reasons.misinformation'
  },
  {
    value: 'copyright',
    labelKey: 'moderation.filters.reasons.copyright'
  },
  { value: 'other', labelKey: 'moderation.filters.reasons.other' }
];

const dateRangeOptions: SelectOption[] = [
  { value: 'all', labelKey: 'moderation.filters.dateRanges.all' },
  {
    value: 'today',
    labelKey: 'moderation.filters.dateRanges.today'
  },
  {
    value: 'yesterday',
    labelKey: 'moderation.filters.dateRanges.yesterday'
  },
  { value: 'week', labelKey: 'moderation.filters.dateRanges.week' },
  {
    value: 'month',
    labelKey: 'moderation.filters.dateRanges.month'
  }
];

const sortOptions: SelectOption[] = [
  { value: 'newest', labelKey: 'moderation.filters.sort.newest' },
  { value: 'oldest', labelKey: 'moderation.filters.sort.oldest' },
  {
    value: 'most_reports',
    labelKey: 'moderation.filters.sort.mostReports'
  },
  {
    value: 'most_engagement',
    labelKey: 'moderation.filters.sort.mostEngagement'
  }
];

/** 根据下拉值查找对应的本地化标签文本，未命中时回退原始值 */
const getOptionLabel = (
  options: SelectOption[],
  value: string
): string => {
  const option = options.find(item => item.value === value);
  return option ? t(option.labelKey) : value;
};
</script>

<template>
  <div class="rounded-[18px] bg-card p-3">
    <div class="grid grid-cols-2 items-center gap-2 sm:grid-cols-3 lg:grid-cols-[minmax(11.25rem,1fr)_repeat(5,minmax(0,7.5rem))_auto]">
      <div class="relative col-span-2 min-w-0 sm:col-span-1">
        <Search
          class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          :model-value="localFilters.search"
          :placeholder="t('moderation.filters.searchPlaceholder')"
          :aria-label="t('moderation.filters.searchPlaceholder')"
          class="h-8 rounded-full border-0 bg-secondary/75 pl-9 text-xs shadow-none"
          @update:model-value="updateSearch"
        />
      </div>

      <Select
        :model-value="localFilters.status"
        @update:model-value="updateStatus"
      >
        <SelectTrigger :aria-label="t('moderation.filters.statusPlaceholder')" class="h-8 w-full min-w-0 rounded-full border-0 bg-secondary/75 text-xs shadow-none">
          <SelectValue
            :placeholder="
              t('moderation.filters.statusPlaceholder')
            "
          />
        </SelectTrigger>
        <SelectContent class="rounded-2xl">
          <SelectItem
            v-for="option in statusOptions"
            :key="option.value"
            :value="option.value"
            class="rounded-xl"
          >
            {{ t(option.labelKey) }}
          </SelectItem>
        </SelectContent>
      </Select>

      <Select :model-value="localFilters.priority" @update:model-value="updatePriority">
        <SelectTrigger class="h-8 w-full min-w-0 rounded-full border-0 bg-secondary/75 text-xs shadow-none">
          <SelectValue />
        </SelectTrigger>
        <SelectContent class="rounded-2xl">
          <SelectItem value="all" class="rounded-xl">{{ t('moderation.filters.priorityAll') }}</SelectItem>
          <SelectItem v-for="priority in ['low', 'normal', 'high', 'urgent']" :key="priority" :value="priority" class="rounded-xl">
            {{ t(`moderation.priority.${priority}`) }}
          </SelectItem>
        </SelectContent>
      </Select>

      <Select
        :model-value="localFilters.reportReason"
        @update:model-value="updateReportReason"
      >
        <SelectTrigger class="h-8 w-full min-w-0 rounded-full border-0 bg-secondary/75 text-xs shadow-none">
          <SelectValue
            :placeholder="
              t('moderation.filters.reportReasonPlaceholder')
            "
          />
        </SelectTrigger>
        <SelectContent class="rounded-2xl">
          <SelectItem
            v-for="option in reportReasonOptions"
            :key="option.value"
            :value="option.value"
            class="rounded-xl"
          >
            {{ t(option.labelKey) }}
          </SelectItem>
        </SelectContent>
      </Select>

      <Select
        :model-value="localFilters.dateRange"
        @update:model-value="updateDateRange"
      >
        <SelectTrigger class="h-8 w-full min-w-0 rounded-full border-0 bg-secondary/75 text-xs shadow-none" :aria-label="t('moderation.filters.dateRangePlaceholder')">
          <SelectValue
            :placeholder="
              t('moderation.filters.dateRangePlaceholder')
            "
          />
        </SelectTrigger>
        <SelectContent class="rounded-2xl">
          <SelectItem
            v-for="option in dateRangeOptions"
            :key="option.value"
            :value="option.value"
            class="rounded-xl"
          >
            {{ t(option.labelKey) }}
          </SelectItem>
        </SelectContent>
      </Select>

      <Select
        :model-value="localFilters.sortBy"
        @update:model-value="updateSortBy"
      >
        <SelectTrigger class="h-8 w-full min-w-0 rounded-full border-0 bg-secondary/75 text-xs shadow-none">
          <SelectValue
            :placeholder="t('moderation.filters.sortPlaceholder')"
          />
        </SelectTrigger>
        <SelectContent class="rounded-2xl">
          <SelectItem
            v-for="option in sortOptions"
            :key="option.value"
            :value="option.value"
            class="rounded-xl"
          >
            {{ t(option.labelKey) }}
          </SelectItem>
        </SelectContent>
      </Select>

      <Button
        v-if="hasActiveFilters"
        variant="ghost"
        size="sm"
        class="h-8 justify-self-start rounded-full text-muted-foreground"
        @click="resetFilters"
      >
        <X class="h-4 w-4" />
        {{ t('common.reset') }}
      </Button>
    </div>

    <!-- 已激活筛选条件标签栏，支持逐项点击清除 -->
    <div
      v-if="hasActiveFilters"
      class="mt-2 flex flex-wrap items-center gap-1.5"
    >
      <span class="text-xs text-muted-foreground">
        {{ t('moderation.filters.current') }}
      </span>

      <button
        v-if="localFilters.search"
        type="button"
        class="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        @click="updateSearch('')"
      >
        {{
          t('moderation.filters.searchBadge', {
            value: localFilters.search
          })
        }}
        <X class="h-3 w-3" />
      </button>

      <button
        v-if="localFilters.status !== 'all'"
        type="button"
        class="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        @click="updateStatus('all')"
      >
        {{
          t('moderation.filters.statusBadge', {
            value: getOptionLabel(
              statusOptions,
              localFilters.status
            )
          })
        }}
        <X class="h-3 w-3" />
      </button>

      <button
        v-if="localFilters.reportReason !== 'all'"
        type="button"
        class="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        @click="updateReportReason('all')"
      >
        {{
          t('moderation.filters.reasonBadge', {
            value: getOptionLabel(
              reportReasonOptions,
              localFilters.reportReason
            )
          })
        }}
        <X class="h-3 w-3" />
      </button>

      <button
        v-if="localFilters.dateRange !== 'all'"
        type="button"
        class="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        @click="updateDateRange('all')"
      >
        {{
          t('moderation.filters.dateBadge', {
            value: getOptionLabel(
              dateRangeOptions,
              localFilters.dateRange
            )
          })
        }}
        <X class="h-3 w-3" />
      </button>
    </div>
  </div>
</template>
