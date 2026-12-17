<script setup lang="ts">
import { reactive, watch } from 'vue';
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

const props = defineProps<{
  items: {
    title: string;
    url: string;
    icon: LucideIcon;
    isActive?: boolean;
    items?: {
      title: string;
      url: string;
      isActive?: boolean;
    }[];
  }[];
}>();

const { t } = useAppLocale();
const route = useRoute();
const openMap = reactive<Record<string, boolean>>({});

watch(
  () => [route.path, route.query.feed, ...props.items.map(item => `${item.title}:${Boolean(item.isActive)}`)] as const,
  () => {
    for (const item of props.items) {
      openMap[item.title] = Boolean(item.isActive);
    }
  },
  { immediate: true }
);
</script>

<template>
  <SidebarGroup>
    <SidebarGroupLabel>{{ t('nav.sections.platform') }}</SidebarGroupLabel>
    <SidebarMenu>
      <Collapsible
        v-for="item in items"
        :key="item.title"
        as-child
        :open="Boolean(openMap[item.title])"
        @update:open="(val: boolean) => { openMap[item.title] = val; }"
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
                    :is-active="subItem.isActive ?? (route.path === subItem.url)"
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
