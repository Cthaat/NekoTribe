<script setup lang="ts">
import { computed } from 'vue';
import {
  Bot,
  Cat,
  Command,
  Compass,
  Flame,
  Info,
  MessageSquare,
  Send,
  Settings2,
  Shield,
  Users,
  type LucideIcon
} from 'lucide-vue-next';
import NavMain from '@/components/NavMain.vue';
import NavSecondary from '@/components/NavSecondary.vue';
import NavUser from '@/components/NavUser.vue';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  type SidebarProps
} from '@/components/ui/sidebar';
import {
  isAccountGroupExtraRoute,
  isSidebarItemActive,
  isTweetDetailPath,
  type SidebarMatchRule
} from '@/utils/sidebar-nav';
import { usePreferenceStore } from '~/stores/user';

const props = withDefaults(defineProps<SidebarProps>(), {
  variant: 'inset'
});

const localePath = useLocalePath();
const route = useRoute();
const { t } = useAppLocale();

const preferenceStore = usePreferenceStore();
const userId = computed(() => preferenceStore.preferences.user.id);

type NavRouteTarget = string | { path: string; query?: Record<string, string> };

interface SidebarSubEntry {
  title: string;
  url: NavRouteTarget;
  match?: SidebarMatchRule;
}

interface SidebarMainEntry {
  title: string;
  url: NavRouteTarget;
  icon: LucideIcon;
  items?: SidebarSubEntry[];
}

interface SidebarSecondaryEntry {
  title: string;
  url: string;
  icon: LucideIcon;
}

const baseNavData = computed<{
  user: { name: string; email: string; avatar: string };
  navMain: SidebarMainEntry[];
  navSecondary: SidebarSecondaryEntry[];
}>(() => ({
  user: {
    name:
      preferenceStore.preferences.user.name ||
      preferenceStore.preferences.user.username ||
      t('nav.user.fallbackName'),
    email:
      preferenceStore.preferences.user.email ||
      t('nav.user.fallbackEmail'),
    avatar:
      preferenceStore.preferences.user.avatarUrl ||
      '/storage/default-avatar.png'
  },
  navMain: [
    {
      title: t('nav.main.discover'),
      url: '/discover',
      icon: Compass,
      items: [
        {
          title: t('nav.main.home'),
          url: '/',
          match: { path: '/', feed: 'default' }
        },
        {
          title: t('nav.main.discover'),
          url: '/discover',
          match: { path: '/discover' }
        },
        {
          title: t('nav.main.trending'),
          url: { path: '/', query: { feed: 'trending' } },
          match: { path: '/', feed: 'trending' }
        }
      ]
    },
    {
      title: t('nav.main.tweet'),
      url: `/tweet/my_tweets/${userId.value}`,
      icon: Cat,
      items: [
        {
          title: t('nav.main.myTweets'),
          url: `/tweet/my_tweets/${userId.value}`,
          match: { path: '/tweet/my_tweets/', prefix: '/tweet/my_tweets/' }
        },
        {
          title: t('nav.main.manageTweets'),
          url: 'account-posts',
          match: { path: '/account/posts' }
        },
        {
          title: t('nav.main.mention'),
          url: `/tweet/mention/${userId.value}`,
          match: { path: '/tweet/mention/', prefix: '/tweet/mention/' }
        },
        {
          title: t('nav.main.bookmark'),
          url: '/account/bookmarks',
          match: { path: '/account/bookmarks' }
        }
      ]
    },
    {
      title: t('nav.main.meow'),
      url: 'meow',
      icon: Send
    },
    {
      title: 'AI',
      url: '/ai/writing',
      icon: Bot,
      items: [
        {
          title: t('aiWriting.title'),
          url: '/ai/writing'
        },
        {
          title: t('aiKnowledge.title'),
          url: '/ai/knowledge'
        },
        {
          title: t('aiUserProvider.title'),
          url: 'account-ai-provider'
        }
      ]
    },
    {
      title: t('nav.main.groups'),
      url: '/groups/discover',
      icon: Users,
      items: [
        { title: t('nav.main.discoverGroups'), url: '/groups/discover' },
        { title: t('nav.main.myGroups'), url: '/groups/my' },
        { title: t('nav.main.groupPosts'), url: '/groups/posts' },
        { title: t('nav.main.invites'), url: '/groups/invites' }
      ]
    },
    {
      title: t('nav.main.chat'),
      url: '/chat',
      icon: MessageSquare
    },
    {
      title: t('nav.main.account'),
      url: 'account-overview',
      icon: Settings2,
      items: [
        { title: t('account.tabs.overview'), url: 'account-overview' },
        { title: t('account.tabs.settings'), url: 'account-settings' },
        { title: t('account.tabs.appearance'), url: 'account-appearance' },
        { title: t('account.tabs.security'), url: 'account-security' }
      ]
    },
    {
      title: t('nav.main.moderation'),
      url: '/moderation/content',
      icon: Shield,
      items: [
        { title: t('nav.main.content'), url: '/moderation/content' },
        { title: t('nav.main.users'), url: '/moderation/users' },
        { title: t('nav.main.reports'), url: '/moderation/reports' },
        { title: t('moderation.aiOps.title'), url: '/moderation/ai' },
        { title: t('nav.main.settings'), url: '/moderation/settings' }
      ]
    }
  ],
  navSecondary: [
    { title: t('nav.secondary.about'), url: '/about', icon: Info },
    {
      title: t('nav.secondary.feedback'),
      url: '/about#in-app-feedback',
      icon: Flame
    }
  ]
}));

const localizedNav = computed(() => {
  const processMenuItem = (item: { url: NavRouteTarget }) => {
    if (typeof item.url === 'string' && (item.url.startsWith('#') || item.url.startsWith('http'))) {
      return item.url;
    }
    if (typeof item.url === 'string' && item.url.includes('#')) {
      const [base, hash] = item.url.split('#');
      return `${localePath(base || '/')}#${hash}`;
    }
    return localePath(item.url);
  };

  return {
    navMain: baseNavData.value.navMain.map(mainItem => ({
      ...mainItem,
      url: processMenuItem(mainItem),
      items: mainItem.items
        ? mainItem.items.map(subItem => ({
            ...subItem,
            url: processMenuItem(subItem)
          }))
        : undefined
    })),
    navSecondary: baseNavData.value.navSecondary.map(item => ({
      ...item,
      url: processMenuItem(item)
    }))
  };
});

const navMainWithActiveState = computed(() => {
  const currentPath = route.path;
  const currentFeed = typeof route.query.feed === 'string' ? route.query.feed : null;
  const normalizedPath = currentPath.replace(/^\/(zh|en)(?=\/|$)/, '') || '/';

  return localizedNav.value.navMain.map(mainItem => {
    const items = mainItem.items?.map(subItem => ({
      ...subItem,
      isActive: isSidebarItemActive(currentPath, currentFeed, subItem.match ?? { path: subItem.url })
    }));
    const childActive = Boolean(items?.some(subItem => subItem.isActive));
    const isTweetGroup = Boolean(
      items?.some(subItem => subItem.match?.prefix === '/tweet/my_tweets/')
    );
    const selfActive = isTweetGroup
      ? normalizedPath.startsWith('/tweet/my_tweets/')
      : currentPath === mainItem.url;
    const isAccountGroup = Boolean(
      items?.some(subItem => subItem.url.endsWith('/account/security'))
    );
    const extraAccountRouteActive =
      isAccountGroup && isAccountGroupExtraRoute(currentPath);

    return {
      ...mainItem,
      items,
      isActive: selfActive || childActive || extraAccountRouteActive || (isTweetGroup && isTweetDetailPath(currentPath))
    };
  });
});
</script>

<template>
  <Sidebar v-bind="props">
    <SidebarHeader>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton size="lg" as-child>
            <NuxtLink :to="localePath('/')">
              <div
                class="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground shadow-xs"
              >
                <Command class="size-4" />
              </div>
              <div class="grid flex-1 text-left text-sm leading-tight">
                <span class="truncate font-semibold tracking-tight">
                  {{ t('app.brand.name') }}
                </span>
                <span class="truncate text-xs text-muted-foreground">
                  {{ t('app.brand.tagline') }}
                </span>
              </div>
            </NuxtLink>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarHeader>
    <SidebarContent>
      <NavMain :items="navMainWithActiveState" />
      <NavSecondary
        :items="localizedNav.navSecondary"
        class="mt-auto"
      />
    </SidebarContent>
    <SidebarFooter>
      <NavUser :user="baseNavData.user" />
    </SidebarFooter>
    <SidebarRail />
  </Sidebar>
</template>
