<script setup lang="ts">
import { ref, computed } from 'vue';
import {
  Users,
  Compass,
  UserCheck,
  Bell,
  FileText
} from 'lucide-vue-next';
import {
  Tabs,
  TabsList,
  TabsTrigger
} from '@/components/ui/tabs';

// 定义页面 meta
definePageMeta({
  layout: 'default'
});

// 当前选中的标签
const activeTab = ref('discover');
const { t } = useAppLocale();
const localePath = useLocalePath();

// 导航标签配置
const tabs = [
  {
    value: 'discover',
    labelKey: 'groups.tabs.discover',
    icon: Compass,
    path: '/groups/discover'
  },
  {
    value: 'my',
    labelKey: 'groups.tabs.my',
    icon: UserCheck,
    path: '/groups/my'
  },
  {
    value: 'posts',
    labelKey: 'groups.tabs.posts',
    icon: FileText,
    path: '/groups/posts'
  },
  {
    value: 'invites',
    labelKey: 'groups.tabs.invites',
    icon: Bell,
    path: '/groups/invites'
  }
];

const tabTransitionName = ref<'tab-slide-forward' | 'tab-slide-back'>('tab-slide-forward');

function updateActiveTab(nextValue: string): void {
  const prevIdx = tabs.findIndex(t => t.value === activeTab.value);
  const nextIdx = tabs.findIndex(t => t.value === nextValue);
  if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
    tabTransitionName.value = nextIdx > prevIdx ? 'tab-slide-forward' : 'tab-slide-back';
  }
  activeTab.value = nextValue;
}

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
const isGroupDetailRoute = computed(() => {
  const slug = route.params.slug;
  return typeof slug === 'string' && slug.trim().length > 0;
});

function syncActiveTab(path: string, animate = true): void {
  const normalized = path.replace(/^\/(zh|en)(?=\/|$)/, '');
  const currentTab = tabs.find(t => normalized === t.path || normalized.startsWith(`${t.path}/`));
  if (currentTab) {
    if (animate) updateActiveTab(currentTab.value);
    else activeTab.value = currentTab.value;
  }
}

// 初始化时根据路由设置标签
onMounted(() => {
  syncActiveTab(currentPath.value, false);
});

// 监听路由变化
watch(currentPath, newPath => {
  syncActiveTab(newPath, true);
});
</script>

<template>
  <div class="mx-auto w-full max-w-5xl overflow-x-clip px-3 py-4 sm:px-6 sm:py-6">
    <!-- 页面标题与分段导航仅在群组目录/列表页显示 -->
    <template v-if="!isGroupDetailRoute">
      <div class="mb-5 flex min-w-0 items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div class="flex size-10 items-center justify-center rounded-lg border border-border/60 bg-muted/60">
            <Users class="h-5 w-5 text-primary" />
          </div>
          <div>
            <h1 class="text-xl font-semibold tracking-tight text-foreground">{{ t('groups.title') }}</h1>
            <p class="text-sm text-muted-foreground">
              {{ t('groups.description') }}
            </p>
          </div>
        </div>
      </div>

      <!-- 线性标签导航 -->
      <Tabs
        :model-value="activeTab"
        class="mb-6"
        @update:model-value="handleTabChange"
      >
        <TabsList
          variant="underline"
          class="gap-4 sm:gap-6"
        >
          <TabsTrigger
            v-for="tab in tabs"
            :key="tab.value"
            :value="tab.value"
            :aria-label="t(tab.labelKey)"
            class="flex-none gap-1.5 rounded-none px-1 py-2.5 text-sm font-medium"
          >
            <component
              :is="tab.icon"
              class="h-4 w-4 shrink-0"
            />
            <span class="hidden sm:inline">{{
              t(tab.labelKey)
            }}</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </template>

    <!-- 子页面内容 -->
    <NuxtPage :transition="{ name: tabTransitionName, mode: 'out-in' }" />
  </div>
</template>
