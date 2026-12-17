<!--
  全局命令面板组件（快捷键 Ctrl/Cmd+K 唤起）：提供页面快速导航、主题/液态玻璃强度切换，
  以及按输入关键词动态生成的帖子/用户/群组/聊天搜索指令；
  支持键盘上下循环选择、中文输入法组合态保护、焦点归还，以及与其他模态框的互斥开启判断。
-->
<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import { useEventListener } from '@vueuse/core';
import { ArrowUpRight, Search } from 'lucide-vue-next';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useSelectionRail } from '@/composables/useSelectionRail';
import LiquidGlassLayer from '@/components/glass/LiquidGlassLayer.vue';
import { CARD_SHADOW, SURFACE_OPTICS } from '@/lib/liquid-glass/constants';
import { useCommandChatSearch } from '@/composables/useCommandChatSearch';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import { readAppShortcut } from '@/utils/app-shortcuts';

/** 命令面板中的单条可执行指令定义 */
interface Command {
  id: string;
  label: string;
  run: () => void;
}

const open = defineModel<boolean>('open', { required: true });
const { t } = useAppLocale();
const route = useRoute();
const localePath = useLocalePath();
const colorMode = useColorMode();
const preferences = usePreferenceStore();
const auth = authQueueFor(useNuxtApp());
const chatSearch = useCommandChatSearch();
// 选中项背景滑动导轨，追踪当前 aria-selected="true" 的选项位置
const { list, style: railStyle } = useSelectionRail('[aria-selected="true"]');
const field = ref<HTMLInputElement>();
const query = ref('');
const selected = ref(0);
const listId = useId();
// 记录面板打开前的焦点元素，关闭时显式归还焦点以保证键盘无障碍体验
let returnFocus: HTMLElement | null = null;

/** 触发聊天记录搜索：未登录或身份切换中仅跳转聊天页，否则附带当前认证代际写入跨页搜索载荷 */
function searchChat(keyword: string) {
  if (!preferences.isLoggedIn || auth.isIdentityChanging) {
    void navigateTo(localePath('/chat'));
    return;
  }
  chatSearch.value = { query: keyword, owner: auth.revision };
  if (route.path !== localePath('/chat')) void navigateTo(localePath('/chat'));
}

/** 构造路由跳转类指令的辅助工厂 */
function link(id: string, path: string, params?: Record<string, string>): Command {
  return {
    id,
    label: t(`commandPalette.${id}`),
    run: () => { void navigateTo(localePath({ path, query: params })); }
  };
}

/**
 * 动态计算当前展示的指令列表：
 * - 无输入时展示默认导航与主题/玻璃特效切换指令
 * - 有输入时前置帖子/用户（至少 2 字符）/群组/聊天搜索项，并追加标题匹配的基础指令
 */
const commands = computed(() => {
  const keyword = query.value.trim();
  const navigation = [
    link('compose', '/meow'),
    link('discover', '/discover'),
    link('groups', '/groups/discover'),
    link('openChat', '/chat'),
    link('writing', '/ai/writing'),
    link('knowledge', '/ai/knowledge'),
    {
      id: 'theme',
      label: t('commandPalette.theme'),
      run: () => {
        const theme = document.documentElement.classList.contains('dark') ? 'light' : 'dark';
        preferences.updatePreference('theme_mode', theme);
        colorMode.preference = theme;
      }
    },
    {
      id: 'glass',
      label: t('commandPalette.glass'),
      run: () => preferences.updatePreference('glass_intensity',
        preferences.preferences.glass_intensity === 'subtle' ? 'standard' : 'subtle')
    }
  ];
  if (!keyword) return navigation;
  const search = [
    link('posts', `/tweet/search/${encodeURIComponent(keyword)}`),
    ...(keyword.length >= 2 ? [link('people', '/discover', { people: keyword })] : []),
    link('findGroups', '/groups/discover', { q: keyword }),
    { id: 'messages', label: t('commandPalette.messages'), run: () => searchChat(keyword) }
  ];
  return [...search, ...navigation.filter(item => item.label.toLowerCase().includes(keyword.toLowerCase()))];
});

function optionId(item: Command) {
  return `${listId}-${item.id}`;
}

const activeOption = computed(() => commands.value[selected.value]);
// 搜索词变化时立即归零选中索引，路由跳转时自动收起面板
watch(query, () => { selected.value = 0; }, { flush: 'sync' });
watch(() => route.path, () => { open.value = false; });
// 打开时捕获触发元素以便关闭后还原焦点，关闭时清空输入与选中索引
watch(open, value => {
  if (value) {
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  } else {
    query.value = '';
    selected.value = 0;
  }
}, { flush: 'sync' });

// 监听全局快捷键切换命令面板；若页面上已有其他阻塞型模态框打开则不抢占焦点
useEventListener('keydown', event => {
  if (readAppShortcut(event) !== 'palette') return;
  const activeModal = '[role="dialog"][data-state="open"]:not([data-slot="popover-content"]), [role="alertdialog"][data-state="open"]';
  if (!open.value && document.querySelector(activeModal)) return;
  event.preventDefault();
  open.value = !open.value;
});

/** 先关闭面板再执行指令动作，避免目标页面过渡时面板残留 */
function execute(item: Command) {
  open.value = false;
  item.run();
}

/** 处理输入框内方向键循环移动与回车执行；忽略 IME 输入法组合态按键 */
function navigateOptions(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented) return;
  if (event.key === 'Enter' && activeOption.value) {
    event.preventDefault();
    execute(activeOption.value);
    return;
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const step = event.key === 'ArrowDown' ? 1 : -1;
  selected.value = (selected.value + step + commands.value.length) % commands.value.length;
  const option = activeOption.value;
  if (option) document.getElementById(optionId(option))?.scrollIntoView({ block: 'nearest' });
}

/** 面板关闭时接管 Radix/Reka 默认焦点回退，将焦点无滚动归还给唤起前的元素 */
function restoreFocus(event: Event) {
  event.preventDefault();
  returnFocus?.focus({ preventScroll: true });
  returnFocus = null;
}
const paletteGlass = SURFACE_OPTICS.popover;
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent
      data-glass-host=""
      class="glass-command gap-2 !overflow-visible sm:max-w-xl"
      @open-auto-focus.prevent="field?.focus()"
      @close-auto-focus="restoreFocus"
    >
      <!-- 液态玻璃光学背景层与外阴影 -->
      <LiquidGlassLayer
        :material="paletteGlass.material"
        :blur="paletteGlass.blur"
        :tint="paletteGlass.tint"
        :optics="paletteGlass.optics"
        :swell="false"
        :pull="false"
      />
      <span
        aria-hidden="true"
        data-glass-shadow=""
        class="pointer-events-none absolute inset-0 rounded-[inherit]"
        :style="{ zIndex: -2, boxShadow: CARD_SHADOW }"
      />
      <DialogTitle class="relative z-10">{{ t('commandPalette.title') }}</DialogTitle>
      <DialogDescription class="sr-only">{{ t('commandPalette.instructions') }}</DialogDescription>
      <!-- 符合 ARIA combobox 规范的关键词输入框 -->
      <div class="relative z-10">
        <Search aria-hidden="true" class="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <input
          ref="field"
          v-model="query"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          :aria-label="t('commandPalette.placeholder')"
          :aria-controls="listId"
          :aria-activedescendant="activeOption ? optionId(activeOption) : undefined"
          :placeholder="t('commandPalette.placeholder')"
          maxlength="100"
          autocomplete="off"
          class="h-11 w-full rounded-full border border-input bg-background/65 pl-9 pr-4 focus-visible:outline-2 focus-visible:outline-ring"
          @keydown="navigateOptions"
        >
      </div>
      <!-- 候选命令列表（带滑动高亮导轨，mousedown.prevent 防止点击时输入框提前失焦） -->
      <ul ref="list" :style="railStyle" :id="listId" role="listbox" :aria-label="t('commandPalette.title')" class="selection-rail relative z-10 isolate max-h-[50dvh] space-y-1 overflow-y-auto">
        <li
          v-for="(item, index) in commands"
          :id="optionId(item)"
          :key="item.id"
          role="option"
          :aria-selected="selected === index"
          class="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-sm"
          :class="selected === index ? 'text-accent-foreground' : undefined"
          @mousedown.prevent
          @click="execute(item)"
          @pointermove="selected = index"
        >
          {{ item.label }}
          <ArrowUpRight aria-hidden="true" class="size-3.5 shrink-0 opacity-60" />
        </li>
      </ul>
    </DialogContent>
  </Dialog>
</template>
