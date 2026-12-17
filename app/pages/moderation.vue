<!--
  审核工作台父级容器页（/moderation）：
  为内容审核、用户管理、举报与申诉、审核设置及 AI 运维五个子页面提供统一标题栏与顶部 Tabs 导航，
  通过双向同步 route.path 与 activeTab 维护标签高亮，并在下方通过 <NuxtPage /> 渲染当前子路由。
-->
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
import { ScrollArea } from '@/components/ui/scroll-area';

const { t } = useAppLocale();
const localePath = useLocalePath();

// 定义页面 meta
definePageMeta({
  layout: 'default'
});

// 当前选中的标签
const activeTab = ref('content');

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

// 处理标签切换
// 更新激活态并导航至对应本地化审核子路径
const handleTabChange = (value: string | number) => {
  const strValue = String(value);
  activeTab.value = strValue;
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
    activeTab.value = currentTab.value;
  }
});
</script>

<template>
  <ScrollArea class="h-[calc(100dvh-4rem)] mobile-scroll-safe">
    <div class="mx-auto max-w-7xl space-y-4 px-3 py-3 sm:px-4 sm:py-4 lg:px-0 lg:py-0">
      <!-- 审核中心页头与子模块切换标签栏 -->
      <section
        class="flex flex-col gap-4 rounded-[20px] bg-card p-4 shadow-[0_1px_3px_rgba(15,23,42,0.03)] dark:shadow-none sm:flex-row sm:items-center sm:justify-between sm:p-5"
      >
        <div class="flex items-center gap-3">
          <span
            class="flex h-10 w-10 items-center justify-center rounded-2xl bg-primary/10 text-primary"
          >
            <Shield class="h-5 w-5" />
          </span>
          <div class="min-w-0">
            <h1 class="text-xl font-semibold tracking-tight">
              {{ t('moderation.title') }}
            </h1>
            <p class="mt-0.5 text-sm text-muted-foreground">
              {{ t('moderation.description') }}
            </p>
          </div>
        </div>

        <Tabs
          :model-value="activeTab"
          @update:model-value="handleTabChange"
          class="w-full overflow-x-auto sm:w-auto"
        >
          <TabsList class="[--tab-inset:4px] [--tab-fill:var(--card)] dark:[--tab-fill:var(--accent)] grid w-full grid-cols-5 rounded-full bg-background/85 p-1 sm:inline-flex sm:w-auto sm:min-w-0 dark:bg-background/80">
            <TabsTrigger
              v-for="tab in tabs"
              :key="tab.value"
              :value="tab.value"
              :aria-label="t(tab.labelKey)"
              class="shrink-0 gap-2 rounded-full border-0 data-[state=active]:font-semibold data-[state=active]:text-foreground dark:data-[state=active]:text-foreground"
            >
              <component :is="tab.icon" class="h-4 w-4" />
              <span class="hidden sm:inline">{{ t(tab.labelKey) }}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </section>

      <!-- 嵌套渲染 /moderation/* 具体审核子页 -->
      <NuxtPage />
    </div>
  </ScrollArea>
</template>
