<!--
  侧边栏次级导航分组组件（NavSecondary）。
  渲染帮助、反馈或外链等辅助入口，按 URL 协议自动在原生 <a>（锚点/邮件/外部新窗口链接）与 <NuxtLink>（站内路由）间分流。
-->
<script setup lang="ts">
import type { LucideIcon } from 'lucide-vue-next';

import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem
} from '@/components/ui/sidebar';

defineProps<{
  items: {
    title: string;
    url: string;
    icon: LucideIcon;
  }[];
}>();

/** 判断链接是否应使用原生 <a> 渲染（页内锚点、HTTP(S) 外链或 mailto），避免被站内路由拦截 */
function isPlainHref(url: string): boolean {
  return (
    url.startsWith('#') ||
    url.startsWith('http://') ||
    url.startsWith('https://') ||
    url.startsWith('mailto:')
  );
}

/** 判断是否为外部网页链接，用于追加新标签页打开及防 opener 泄露安全属性 */
function isExternalHref(url: string): boolean {
  return (
    url.startsWith('http://') || url.startsWith('https://')
  );
}
</script>

<template>
  <SidebarGroup>
    <SidebarGroupContent>
      <SidebarMenu>
        <SidebarMenuItem v-for="item in items" :key="item.title">
          <SidebarMenuButton as-child size="sm">
            <a
              v-if="isPlainHref(item.url)"
              :href="item.url"
              :target="isExternalHref(item.url) ? '_blank' : undefined"
              :rel="
                isExternalHref(item.url)
                  ? 'noreferrer noopener'
                  : undefined
              "
            >
              <component :is="item.icon" />
              <span>{{ item.title }}</span>
            </a>
            <NuxtLink v-else :to="item.url">
              <component :is="item.icon" />
              <span>{{ item.title }}</span>
            </NuxtLink>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarGroupContent>
  </SidebarGroup>
</template>
