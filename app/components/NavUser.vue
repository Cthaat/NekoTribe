<!--
  侧边栏底部当前用户菜单组件（NavUser）。
  展示用户头像、昵称与邮箱触发器，下拉菜单提供升级会员、账号概览、账单、个人通知跳转及安全登出功能；
  登出流程依赖 preferenceStore 的会话版本校验，防止并发身份切换引起过期回调误跳登录页。
-->
<script setup lang="ts">
import { computed } from 'vue';
import {
  BadgeCheck,
  Bell,
  ChevronsUpDown,
  CreditCard,
  LogOut,
  Sparkles
} from 'lucide-vue-next';

import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar
} from '@/components/ui/sidebar';
import { usePreferenceStore } from '~/stores/user';
import { toast } from 'vue-sonner';

const localePath = useLocalePath();

const props = defineProps<{
  user: {
    name: string;
    email: string;
    avatar: string;
  };
}>();

import { navigateTo } from '#app';
const preferenceStore = usePreferenceStore();
// 登出请求防重入锁，避免重复触发会话销毁接口
const isLoading = ref(false);
const { t } = useAppLocale();

/** 头像兜底缩写：按昵称 -> 邮箱 -> 'NT' 顺序取前两位大写字母 */
const userInitials = computed(() => {
  const name = props.user.name || props.user.email || 'NT';
  return name.slice(0, 2).toUpperCase();
});

/** 执行当前会话登出，校验返回结果仍属于当前认证版本后弹出提示并跳转至登录页 */
async function handleLogout() {
  if (isLoading.value) return;

  isLoading.value = true;
  try {
    const result = await preferenceStore.logoutCurrentSession();
    // 若登出期间发生了新的身份变更，忽略该过期登出结果以避免错乱跳转
    if (!result || !preferenceStore.isAuthCurrent(result.revision)) return;
    if (!result.ok) throw result.error;
    toast(t('nav.user.logoutSuccess'));
    navigateTo(localePath('/auth/login'));
  } catch (error) {
    toast.error(t('nav.user.logoutError'));
  } finally {
    isLoading.value = false;
  }
}

// 依据侧边栏移动端状态决定下拉菜单弹出方向（移动端向下，桌面端向右）
const { isMobile } = useSidebar();

/** 按命名路由跳转至账号设置相关子页面 */
function goToUserMenuRoute(routeName: string): void {
  void navigateTo(localePath(routeName));
}

/** 跳转至当前登录用户的站内通知中心 */
function goToNotifications(): void {
  void navigateTo(
    localePath(
      `/user/${preferenceStore.preferences.user.id}/notifications`
    )
  );
}
</script>

<template>
  <SidebarMenu>
    <SidebarMenuItem>
      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <SidebarMenuButton
            size="lg"
            class="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
          >
            <Avatar class="h-8 w-8 rounded-lg ring-1 ring-sidebar-border">
              <AvatarImage
                :src="user.avatar"
                :alt="user.name"
              />
              <AvatarFallback
                class="rounded-lg bg-primary/10 text-xs font-semibold text-primary"
              >
                {{ userInitials }}
              </AvatarFallback>
            </Avatar>
            <div
              class="grid flex-1 text-left text-sm leading-tight"
            >
              <span class="truncate font-medium">{{
                user.name
              }}</span>
              <span class="truncate text-xs text-muted-foreground">{{
                user.email
              }}</span>
            </div>
            <ChevronsUpDown class="ml-auto size-4 text-muted-foreground" />
          </SidebarMenuButton>
        </DropdownMenuTrigger>

        <DropdownMenuContent
          class="w-[--reka-dropdown-menu-trigger-width] min-w-56 rounded-lg"
          :side="isMobile ? 'bottom' : 'right'"
          align="end"
          :side-offset="4"
        >
          <DropdownMenuLabel class="p-0 font-normal">
            <div
              class="flex items-center gap-2 px-1 py-1.5 text-left text-sm"
            >
              <Avatar class="h-8 w-8 rounded-lg ring-1 ring-border">
                <AvatarImage
                  :src="user.avatar"
                  :alt="user.name"
                />
                <AvatarFallback
                  class="rounded-lg bg-primary/10 text-xs font-semibold text-primary"
                >
                  {{ userInitials }}
                </AvatarFallback>
              </Avatar>
              <div
                class="grid flex-1 text-left text-sm leading-tight"
              >
                <span class="truncate font-semibold">{{
                  user.name
                }}</span>
                <span class="truncate text-xs text-muted-foreground">{{
                  user.email
                }}</span>
              </div>
            </div>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem
              @select="goToUserMenuRoute('account-pro')"
            >
              <Sparkles class="h-4 w-4" />
              {{ t('nav.user.upgrade') }}
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem
              @select="goToUserMenuRoute('account-overview')"
            >
              <BadgeCheck class="h-4 w-4" />
              {{ t('nav.user.account') }}
            </DropdownMenuItem>
            <DropdownMenuItem
              @select="goToUserMenuRoute('account-billing')"
            >
              <CreditCard class="h-4 w-4" />
              {{ t('nav.user.billing') }}
            </DropdownMenuItem>
            <DropdownMenuItem @select="goToNotifications">
              <Bell class="h-4 w-4" />
              {{ t('nav.user.notifications') }}
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            class="text-destructive focus:text-destructive"
            :disabled="isLoading"
            @select="handleLogout"
          >
            <LogOut class="h-4 w-4" />
            {{ t('nav.user.logout') }}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  </SidebarMenu>
</template>
