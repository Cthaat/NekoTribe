<!--
  Pro 会员与配额管理页面（/account/pro）。
  以 quota-first 模式复用 AccountResources 组件优先呈现配额与订阅状态，
  并在底部提供跳转到自定义 AI 服务商配置页的入口链接。
-->
<script setup lang="ts">
const { t } = useAppLocale();
const localePath = useLocalePath();
</script>

<template>
  <div class="space-y-4">
    <!-- 配额优先展示的资源与订阅面板 -->
    <AccountResources quota-first />
    <!-- 引导至自定义 AI 服务商配置页的快捷入口 -->
    <NuxtLink :to="localePath('/account/ai-provider')" class="inline-flex px-4 pb-4 text-sm font-medium text-primary underline-offset-4 hover:underline">
      {{ t('aiUserProvider.title') }}
    </NuxtLink>
  </div>
</template>
