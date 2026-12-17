<!--
  侧边栏平台主导航分组组件（NavMain）。
  基于 Collapsible 与 SidebarMenu 渲染一级导航及可折叠二级子菜单，
  支持依据 item.isActive 自动展开所属分组，并按当前 route.path 精确标记子路由激活态。
-->
<script setup lang="ts">
import { ChevronRight, type LucideIcon } from 'lucide-vue-next';
import { useRoute } from 'vue-router';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '@/components/ui/collapsible';
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem
} from '@/components/ui/sidebar';

/** 主导航入参：支持单层路由项或携带子路由数组的可折叠分组项 */
defineProps<{
  items: {
    title: string;
    url: string;
    icon: LucideIcon;
    isActive?: boolean;
    items?: {
      title: string;
      url: string;
    }[];
  }[];
}>();

const { t } = useAppLocale();
// 用于与子菜单项 url 比对以高亮当前所在子页面
const route = useRoute();
</script>

<template>
  <SidebarGroup>
    <SidebarGroupLabel>{{ t('nav.sections.platform') }}</SidebarGroupLabel>
    <SidebarMenu>
      <Collapsible
        v-for="item in items"
        :key="item.title"
        as-child
        :default-open="item.isActive"
      >
        <SidebarMenuItem>
          <SidebarMenuButton
            as-child
            :is-active="item.isActive"
            :tooltip="item.title"
          >
            <NuxtLink :to="item.url">
              <component :is="item.icon" />
              <span>{{ item.title }}</span>
            </NuxtLink>
          </SidebarMenuButton>
          <!-- 存在子菜单时渲染展开箭头触发器及可折叠子导航列表 -->
          <template v-if="item.items?.length">
            <CollapsibleTrigger as-child>
              <SidebarMenuAction class="data-[state=open]:rotate-90">
                <ChevronRight />
                <span class="sr-only">{{ t('common.toggle') }}</span>
              </SidebarMenuAction>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <SidebarMenuSub>
                <SidebarMenuSubItem
                  v-for="subItem in item.items"
                  :key="subItem.title"
                >
                  <SidebarMenuSubButton
                    as-child
                    :is-active="route.path === subItem.url"
                  >
                    <NuxtLink :to="subItem.url">
                      <span>{{ subItem.title }}</span>
                    </NuxtLink>
                  </SidebarMenuSubButton>
                </SidebarMenuSubItem>
              </SidebarMenuSub>
            </CollapsibleContent>
          </template>
        </SidebarMenuItem>
      </Collapsible>
    </SidebarMenu>
  </SidebarGroup>
</template>
