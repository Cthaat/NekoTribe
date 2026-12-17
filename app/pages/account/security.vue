<!--
  账户安全设置页面（/account/security）。
  渲染安全中心标题卡片，并委托 SecurityPage 组件提供密码、两步验证、Passkey 与第三方账号绑定等安全管理功能。
-->
<script setup lang="ts">
import { ShieldCheck } from 'lucide-vue-next';
import SecurityPage from '@/components/SecurityPage.vue';

const { t } = useAppLocale();
</script>

<template>
  <div class="grid gap-4">
    <section
      class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header class="flex items-start gap-3">
        <span
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
        >
          <ShieldCheck class="h-4 w-4" />
        </span>
        <div class="min-w-0 grid gap-0.5">
          <h2 class="text-lg font-semibold tracking-tight">
            {{ t('account.security.title') }}
          </h2>
          <p class="text-xs text-muted-foreground">
            {{ t('account.security.description') }}
          </p>
        </div>
      </header>
    </section>

    <!-- 核心安全管理面板（修改密码、2FA、Passkey、OAuth 绑定等） -->
    <SecurityPage />
  </div>
</template>
