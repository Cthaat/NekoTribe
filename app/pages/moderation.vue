<script setup lang="ts">
import { ref, computed } from 'vue';
import {
  Shield,
  FileText,
  Users,
  Settings,
  BarChart3,
  Activity
} from 'lucide-vue-next';
import {
  Tabs,
  TabsList,
  TabsTrigger
} from '@/components/ui/tabs';

const { t } = useAppLocale();
const localePath = useLocalePath();

// 定义页面 meta
definePageMeta({
  layout: 'default'
});

// 当前选中的标签及切换方向
const activeTab = ref('content');
const tabTransitionName = ref<'tab-slide-forward' | 'tab-slide-back'>('tab-slide-forward');

// 导航标签配置
const tabs = [
  {
    value: 'content',
    labelKey: 'moderation.tabs.content',
    icon: FileText,
    path: '/moderation/content'
  },
  {
    value: 'users',
    labelKey: 'moderation.tabs.users',
    icon: Users,
    path: '/moderation/users'
  },
  {
    value: 'reports',
    labelKey: 'moderation.tabs.reports',
    icon: BarChart3,
    path: '/moderation/reports'
  },
  {
    value: 'settings',
    labelKey: 'moderation.tabs.settings',
    icon: Settings,
    path: '/moderation/settings'
  },
  {
    value: 'ai',
    labelKey: 'moderation.aiOps.title',
    icon: Activity,
    path: '/moderation/ai'
  }
];

const updateActiveTab = (nextValue: string) => {
  const prevIdx = tabs.findIndex(t => t.value === activeTab.value);
  const nextIdx = tabs.findIndex(t => t.value === nextValue);
  if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
    tabTransitionName.value = nextIdx > prevIdx ? 'tab-slide-forward' : 'tab-slide-back';
  }
  activeTab.value = nextValue;
};

// 处理标签切换
const handleTabChange = (value: string | number) => {
  const strValue = String(value);
  updateActiveTab(strValue);
  const tab = tabs.find(t => t.value === strValue);
  if (tab) {
    navigateTo(localePath(tab.path));
  }
};

// 根据当前路由设置活动标签
const route = useRoute();
const currentPath = computed(() => route.path);

// 初始化时根据路由设置标签
onMounted(() => {
  const currentTab = tabs.find(t =>
    currentPath.value.includes(t.value)
  );
  if (currentTab) {
    activeTab.value = currentTab.value;
  }
});

// 监听路由变化
watch(currentPath, newPath => {
  const currentTab = tabs.find(t =>
    newPath.includes(t.value)
  );
  if (currentTab) {
    updateActiveTab(currentTab.value);
  }
});
</script>

<template>
  <div class="mx-auto w-full max-w-7xl space-y-3.5 px-3 py-3 sm:px-6 sm:py-4">
    <header class="space-y-3">
      <div class="flex items-center gap-3">
        <span
          class="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground shadow-xs"
        >
          <Shield class="size-4" />
        </span>
        <div class="min-w-0">
          <h1 class="text-lg font-semibold tracking-tight text-foreground sm:text-xl">
            {{ t('moderation.title') }}
          </h1>
          <p class="text-xs text-muted-foreground sm:text-sm">
            {{ t('moderation.description') }}
          </p>
        </div>
      </div>

      <Tabs
        :model-value="activeTab"
        class="w-full overflow-x-auto"
        @update:model-value="handleTabChange"
      >
        <TabsList variant="underline" class="gap-6">
          <TabsTrigger
            v-for="tab in tabs"
            :key="tab.value"
            :value="tab.value"
            :aria-label="t(tab.labelKey)"
            class="flex-none gap-2 rounded-none px-1 py-2.5 text-sm"
          >
            <component :is="tab.icon" class="size-4" />
            <span>{{ t(tab.labelKey) }}</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </header>

    <NuxtPage :transition="{ name: tabTransitionName, mode: 'out-in' }" />
  </div>
</template>
