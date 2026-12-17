<!--
  生日选择日历组件：基于 Reka UI CalendarRoot 封装，提供年份与月份快速下拉跳转
  （默认可选范围为当前年份往前推 100 年，无初值时默认定位到 18 年前的 1 月 1 日），
  并通过 @internationalized/date 的 DateValue 与父级表单执行受控双向同步。
-->
<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue';
import {
  CalendarDate,
  type DateValue,
  getLocalTimeZone,
  today
} from '@internationalized/date';
import {
  CalendarCell,
  CalendarCellTrigger,
  CalendarGrid,
  CalendarGridBody,
  CalendarGridHead,
  CalendarGridRow,
  CalendarHeadCell
} from '@/components/ui/calendar';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { CalendarRoot, type AcceptableValue } from 'reka-ui';

const props = defineProps<{
  modelValue?: DateValue;
  minYear?: number;
  maxYear?: number;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: DateValue | undefined): void;
}>();

const { locale } = useAppLocale();

const todayDate = today(getLocalTimeZone());
// 默认年份区间为 [今年 - 100, 今年]，支持通过 props 覆盖边界
const maxYear = computed(() => props.maxYear ?? todayDate.year);
const minYear = computed(() => props.minYear ?? todayDate.year - 100);

// 日历当前展示的基准年月；未传入初始生日时默认定位至 18 年前以减少翻年操作
const placeholder = shallowRef<DateValue>(
  props.modelValue ?? new CalendarDate(todayDate.year - 18, 1, 1)
);

// 外部受控值更新时，将日历视图同步定位到对应年月
watch(
  () => props.modelValue,
  value => {
    if (value) placeholder.value = value;
  }
);

/** 降序生成可选年份列表（最新年份排在顶部） */
const years = computed(() => {
  const result: number[] = [];
  for (let y = maxYear.value; y >= minYear.value; y--) result.push(y);
  return result;
});

const monthFormatter = computed(
  () =>
    new Intl.DateTimeFormat(
      locale.value === 'zh' ? 'zh-CN' : 'en-US',
      { month: 'long' }
    )
);

/** 按当前应用语言生成 1~12 月的本地化月份选项 */
const months = computed(() =>
  Array.from({ length: 12 }, (_, i) => ({
    value: i + 1,
    label: monthFormatter.value.format(new Date(2000, i, 1))
  }))
);

/** 切换展示年份：保留当前月份并更新日历 placeholder */
function onYearChange(value: AcceptableValue): void {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const year = Number(value);
  if (!Number.isFinite(year)) return;
  placeholder.value = placeholder.value.set({ year });
}

/** 切换展示月份：显式将 day 归置为 1 号，避免 31 号切到小月/二月产生日期溢出 */
function onMonthChange(value: AcceptableValue): void {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const month = Number(value);
  if (!Number.isFinite(month)) return;
  placeholder.value = placeholder.value.set({ month, day: 1 });
}
</script>

<template>
  <CalendarRoot
    v-slot="{ grid, weekDays }"
    :model-value="props.modelValue"
    :placeholder="placeholder"
    class="grid gap-3 p-3"
    @update:model-value="emit('update:modelValue', $event as DateValue | undefined)"
    @update:placeholder="placeholder = $event"
  >
    <!-- 顶部月份与年份快捷下拉选择器 -->
    <div
      class="flex items-center justify-center gap-2 border-b border-border/60 pb-3"
    >
      <Select
        :model-value="String(placeholder.month)"
        @update:model-value="onMonthChange"
      >
        <SelectTrigger
          class="h-8 w-[120px] rounded-md text-xs font-medium shadow-xs"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem
            v-for="m in months"
            :key="m.value"
            :value="String(m.value)"
          >
            {{ m.label }}
          </SelectItem>
        </SelectContent>
      </Select>
      <Select
        :model-value="String(placeholder.year)"
        @update:model-value="onYearChange"
      >
        <SelectTrigger
          class="h-8 w-[96px] rounded-md text-xs font-medium tabular-nums shadow-xs"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent class="max-h-64">
          <SelectItem
            v-for="y in years"
            :key="y"
            :value="String(y)"
            class="tabular-nums"
          >
            {{ y }}
          </SelectItem>
        </SelectContent>
      </Select>
    </div>

    <!-- 月历网格主体 -->
    <div
      class="flex flex-col gap-y-4 sm:flex-row sm:gap-x-4 sm:gap-y-0"
    >
      <CalendarGrid
        v-for="month in grid"
        :key="month.value.toString()"
      >
        <CalendarGridHead>
          <CalendarGridRow>
            <CalendarHeadCell
              v-for="day in weekDays"
              :key="day"
              class="text-[11px] font-medium uppercase tracking-wider text-muted-foreground"
            >
              {{ day }}
            </CalendarHeadCell>
          </CalendarGridRow>
        </CalendarGridHead>
        <CalendarGridBody>
          <CalendarGridRow
            v-for="(weekDates, index) in month.rows"
            :key="`weekDate-${index}`"
            class="mt-2 w-full"
          >
            <CalendarCell
              v-for="weekDate in weekDates"
              :key="weekDate.toString()"
              :date="weekDate"
            >
              <CalendarCellTrigger
                :day="weekDate"
                :month="month.value"
              />
            </CalendarCell>
          </CalendarGridRow>
        </CalendarGridBody>
      </CalendarGrid>
    </div>
  </CalendarRoot>
</template>
