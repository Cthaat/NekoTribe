<!--
  账户综合设置页面（/account/settings）。
  汇聚通用偏好、可见性隐私、安全中心，以及受运行时开关 b31ClientEnabled 控制的 B31 扩展模块
  （主题串创作入口、推送偏好、用户列表与账户数据导出），并由 AccountSessionGate 统一隔离失效会话。
-->
<script setup lang="ts">
import { computed, ref } from 'vue';
import { Sparkles } from 'lucide-vue-next';
import AccountSessionGate from '@/components/AccountSessionGate.vue';
import AccountSettingsPreferences from '@/components/AccountSettingsPreferences.vue';
import AccountVisibilitySettings from '@/components/AccountVisibilitySettings.vue';
import SecurityPage from '@/components/SecurityPage.vue';
import B31PushAndPrefsPanel from '@/components/b31/B31PushAndPrefsPanel.vue';
import B31UserListsPanel from '@/components/b31/B31UserListsPanel.vue';
import B31AccountExportsPanel from '@/components/b31/B31AccountExportsPanel.vue';
import B31PostThreadDialog from '@/components/b31/B31PostThreadDialog.vue';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import { isB31ClientEnabled } from '@/utils/b31-client';

const { t } = useAppLocale();
// 根据公共运行时配置判断是否启用 B31 客户端扩展面板组
const b31ClientEnabled = computed(() =>
  isB31ClientEnabled(useRuntimeConfig().public)
);
// 控制 B31 主题串创建对话框的开关状态
const b31ThreadComposeOpen = ref(false);
</script>

<template>
  <div class="grid gap-4">
    <!-- 基础设置区：通用偏好、隐私可见性（均受会话守卫保护）及安全中心 -->
    <AccountSessionGate>
      <AccountSettingsPreferences />
    </AccountSessionGate>
    <AccountSessionGate>
      <AccountVisibilitySettings />
    </AccountSessionGate>
    <SecurityPage />
    <!-- B31 客户端特性启用时挂载的扩展模块：主题串创作、推送偏好、用户列表与数据导出 -->
    <template v-if="b31ClientEnabled">
      <AccountSessionGate>
        <LiquidGlassSurface preset="island" class="flex items-center justify-between gap-3 rounded-2xl p-4">
          <div class="text-sm font-semibold">{{ t('b31.thread.composeTitle') }}</div>
          <Button size="sm" @click="b31ThreadComposeOpen = true">
            <Sparkles class="mr-1.5 h-3.5 w-3.5" />
            {{ t('b31.thread.openCompose') }}
          </Button>
        </LiquidGlassSurface>
      </AccountSessionGate>
      <AccountSessionGate>
        <B31PushAndPrefsPanel />
      </AccountSessionGate>
      <AccountSessionGate>
        <B31UserListsPanel />
      </AccountSessionGate>
      <AccountSessionGate>
        <B31AccountExportsPanel />
      </AccountSessionGate>
      <B31PostThreadDialog
        v-model:open="b31ThreadComposeOpen"
        mode="create"
      />
    </template>
  </div>
</template>
