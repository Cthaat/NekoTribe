<!--
  液态玻璃分段选择器（LiquidGlassSegmented）：
  - 组合 `LiquidGlassLens`（WebGL2 折射透镜）与 `useLiquidScrub`（指针横向擦洗胶囊），提供支持鼠标/触摸滑动切换的 `tablist`。
  - 遵循 WAI-ARIA 分段导航规范：维护 roving `tabindex` 并支持方向键、`Home`/`End` 在可用项之间循环切换焦点。
-->
<script setup lang="ts">
import { computed, ref } from 'vue';
import { useLiquidScrub } from '@/composables/useLiquidScrub';
import LiquidGlassLens from '@/components/glass/LiquidGlassLens.vue';

/** 分段选择器单个选项定义。 */
export interface LiquidGlassSegmentOption {
  value: string;
  label: string;
  disabled?: boolean;
}

const props = withDefaults(
  defineProps<{
    items: readonly LiquidGlassSegmentOption[];
    modelValue: string;
    ariaLabel?: string;
    tone?: 'primary' | 'tonal';
    disabled?: boolean;
  }>(),
  {
    ariaLabel: undefined,
    tone: 'primary',
    disabled: false,
  }
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
}>();

const tabRefs = ref<HTMLButtonElement[]>([]);

/** 选中指定选项并向父组件派发 `update:modelValue`；禁用态或值未变化时忽略。 */
function selectItem(item: LiquidGlassSegmentOption): void {
  if (props.disabled || item.disabled || item.value === props.modelValue) return;
  emit('update:modelValue', item.value);
}
const activeIndex = computed(() =>
  props.items.findIndex(item => item.value === props.modelValue)
);

// 接入液态擦洗交互：按下并横向拖过选项轨道时实时计算胶囊位姿并在跨项时触发选中
const { events, pressed, pillStyle, itemStyle } = useLiquidScrub(activeIndex, index => {
  if (props.disabled) return;
  const item = props.items[index];
  if (item) selectItem(item);
});

// 计算当前可获得 Tab 焦点的选项索引（roving tabindex）
const tabStop = computed(() =>
  props.items.findIndex(item => item.value === props.modelValue && !item.disabled)
);

/** 处理分段栏键盘导航：跳过禁用项，按方向键/Home/End 循环移动选中项与焦点。 */
function onKeyDown(event: KeyboardEvent, currentIndex: number): void {
  if (props.disabled || props.items.length === 0) return;
  const enabledIndices = props.items
    .map((item, idx) => (item.disabled ? -1 : idx))
    .filter(idx => idx >= 0);
  if (enabledIndices.length === 0) return;

  let nextIdx: number | null = null;
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    const pos = enabledIndices.indexOf(currentIndex);
    nextIdx = enabledIndices[(pos + 1) % enabledIndices.length] ?? enabledIndices[0]!;
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    const pos = enabledIndices.indexOf(currentIndex);
    nextIdx = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length] ?? enabledIndices[0]!;
  } else if (event.key === 'Home') {
    nextIdx = enabledIndices[0]!;
  } else if (event.key === 'End') {
    nextIdx = enabledIndices[enabledIndices.length - 1]!;
  }
  if (nextIdx === null) return;
  event.preventDefault();
  const item = props.items[nextIdx];
  if (item) {
    selectItem(item);
    tabRefs.value[nextIdx]?.focus();
  }
}
</script>

<template>
  <div
    role="tablist"
    data-glass-host=""
    :aria-label="ariaLabel"
    v-on="events"
    :data-pressed="pressed && !disabled"
    class="liquid-scrub relative isolate grid flex-1 rounded-full bg-secondary p-1"
    :style="{ gridTemplateColumns: `repeat(${Math.max(1, items.length)}, minmax(0, 1fr))` }"
  >
    <!-- WebGL 滑动玻璃透镜层：追踪 [data-glass-highlight] 实现折射切换动效 -->
    <LiquidGlassLens :value="modelValue" :disabled="disabled" />
    <!-- 指针按压擦洗时显示的连续跟随胶囊（松手后交还各选项静态高亮） -->
    <span
      v-if="items.length > 0 && pressed && !disabled"
      aria-hidden="true"
      class="pointer-events-none absolute top-1 bottom-1 left-1 rounded-full liquid-glass-active-pill scrub-pill"
      :class="
        tone === 'primary'
          ? 'bg-primary shadow-[0_2px_8px_rgba(0,122,255,0.28)] dark:shadow-none'
          : 'bg-card shadow-[0_1px_2px_rgba(15,23,42,0.06)] dark:shadow-none'
      "
      :style="{
        width: `calc((100% - 8px) / ${items.length})`,
        ...pillStyle
      }"
    />
    <button
      v-for="(item, index) in items"
      data-scrub-item
      :key="item.value"
      ref="tabRefs"
      role="tab"
      type="button"
      :disabled="disabled || item.disabled"
      :aria-selected="modelValue === item.value"
      :tabindex="index === (tabStop >= 0 ? tabStop : items.findIndex(option => !option.disabled)) ? 0 : -1"
      class="pressable relative z-10 flex h-8 items-center justify-center rounded-full px-2 text-[13px] transition-colors duration-200 outline-none select-none [[data-glass-moving]_&]:transition-none focus-visible:ring-2 focus-visible:ring-[#3291FF] disabled:pointer-events-none disabled:opacity-50"
      :class="
        modelValue === item.value
          ? tone === 'primary'
            ? 'font-semibold text-primary-foreground [[data-glass-traveling]_&]:text-muted-foreground'
            : 'font-semibold text-foreground [[data-glass-traveling]_&]:text-muted-foreground'
          : 'font-medium text-muted-foreground hover:text-foreground'
      "
      :style="[itemStyle(index), { '--scrub-color': tone === 'primary' ? 'var(--primary-foreground)' : 'var(--foreground)' }]"
      @click="selectItem(item)"
      @keydown="onKeyDown($event, index)"
    >
      <span
        v-if="modelValue === item.value"
        aria-hidden="true"
        data-glass-highlight=""
        class="pointer-events-none absolute inset-0 rounded-full transition-opacity duration-150 [[data-glass-moving]_&]:opacity-0"
        :class="[
          tone === 'primary'
            ? 'bg-primary shadow-[0_2px_8px_rgba(0,122,255,0.28)] dark:shadow-none'
            : 'bg-card shadow-[0_1px_2px_rgba(15,23,42,0.06)] dark:shadow-none',
          pressed && !disabled ? 'opacity-0' : undefined
        ]"
      />
      <span class="relative z-20 truncate">{{ item.label }}</span>
    </button>
  </div>
</template>
