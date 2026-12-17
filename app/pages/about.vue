<!--
  产品“关于”页面（/about）。
  展示 NekoTribe 平台核心功能特性、仓库/文档/反馈与站内群组入口，
  并聚合静态导入的移动端（Neko）、Web 端（shadcn-web）及服务端（oracle-server）版本构建信息。
-->
<script setup lang="ts">
import type { LucideIcon } from 'lucide-vue-next';
import {
  ArrowUpRight,
  BadgeCheck,
  Bot,
  Github,
  MessageSquare,
  RadioTower,
  ShieldCheck,
  Sparkles,
  Users
} from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import nekoVersion from '../../config/versions/Neko.json';
import oracleServerVersion from '../../config/versions/oracle-server.json';
import shadcnWebVersion from '../../config/versions/shadcn-web.json';

definePageMeta({
  layout: 'default'
});

/** 静态版本配置文件结构，对应 config/versions/*.json 字段 */
interface VersionConfig {
  serviceName: string;
  version: string;
  tag: string;
  releaseDate: string;
  buildNumber: string;
}

/** 特性与相关链接图标容器支持的语义色调 */
type Tone = 'primary' | 'sky' | 'emerald' | 'amber' | 'violet';

/** 平台核心特性卡片展示模型，可选携带子功能站内快捷链接 */
interface FeatureCard {
  title: string;
  description: string;
  icon: LucideIcon;
  tone: Tone;
  links?: { label: string; to: string }[];
}

/** 相关链接卡片模型，通过 external 区分外链新开与站内 SPA 导航 */
interface RelatedLink {
  title: string;
  description: string;
  url: string;
  external: boolean;
  icon: LucideIcon;
  tone: Tone;
}

/** 各端版本卡片绑定数据 */
interface VersionCard {
  label: string;
  config: VersionConfig;
}

const { t } = useAppLocale();
const localePath = useLocalePath();

const repositoryUrl = 'https://github.com/Cthaat/NekoTribe';
const issuesUrl = `${repositoryUrl}/issues`;
const docsUrl = `${repositoryUrl}/tree/master/docs`;

// 语义色调到图标容器浅/深色背景及前景色类名的映射表
const toneIconClassMap: Record<Tone, string> = {
  primary: 'bg-primary/10 text-primary',
  sky: 'bg-sky-500/10 text-sky-600 dark:text-sky-400',
  emerald:
    'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  amber: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
  violet:
    'bg-violet-500/10 text-violet-600 dark:text-violet-400'
};

// 响应当前语言生成平台特性列表；AI 特性项附带知识库与写作助手直达入口
const features = computed<FeatureCard[]>(() => [
  {
    title: t('about.features.social.title'),
    description: t('about.features.social.description'),
    icon: Sparkles,
    tone: 'primary'
  },
  {
    title: t('about.features.groups.title'),
    description: t('about.features.groups.description'),
    icon: Users,
    tone: 'sky'
  },
  {
    title: t('about.features.realtime.title'),
    description: t('about.features.realtime.description'),
    icon: MessageSquare,
    tone: 'emerald'
  },
  {
    title: t('about.features.safety.title'),
    description: t('about.features.safety.description'),
    icon: ShieldCheck,
    tone: 'amber'
  },
  {
    title: t('about.features.ai.title'),
    description: t('about.features.ai.description'),
    icon: Bot,
    tone: 'violet',
    links: [
      { label: t('aiKnowledge.title'), to: localePath('/ai/knowledge') },
      { label: t('aiWriting.title'), to: localePath('/ai/writing') }
    ]
  }
]);

// 汇总开源仓库、文档、问题反馈（外链）及站内群组发现入口
const relatedLinks = computed<RelatedLink[]>(() => [
  {
    title: t('about.links.repository.title'),
    description: t('about.links.repository.description'),
    url: repositoryUrl,
    external: true,
    icon: Github,
    tone: 'primary'
  },
  {
    title: t('about.links.docs.title'),
    description: t('about.links.docs.description'),
    url: docsUrl,
    external: true,
    icon: BadgeCheck,
    tone: 'emerald'
  },
  {
    title: t('about.links.feedback.title'),
    description: t('about.links.feedback.description'),
    url: issuesUrl,
    external: true,
    icon: RadioTower,
    tone: 'amber'
  },
  {
    title: t('about.links.groups.title'),
    description: t('about.links.groups.description'),
    url: localePath('/groups/discover'),
    external: false,
    icon: Users,
    tone: 'sky'
  }
]);

// 汇总客户端、Web 端与服务端三端静态版本构建清单
const versions = computed<VersionCard[]>(() => [
  {
    label: t('about.versions.app'),
    config: nekoVersion
  },
  {
    label: t('about.versions.web'),
    config: shadcnWebVersion
  },
  {
    label: t('about.versions.server'),
    config: oracleServerVersion
  }
]);

/** 截取发布日期前缀（YYYY-MM-DD），缺失时回退为“未知”本地化文案 */
function releaseDateLabel(value: string): string {
  return value
    ? value.slice(0, 10)
    : t('about.versions.unknown');
}

/** 统一处理相关链接点击：外链保留原生跳转，站内链接拦截后改用客户端路由导航 */
function handleRelatedLinkClick(
  link: RelatedLink,
  event: MouseEvent
): void {
  // 外链交给浏览器按 target="_blank" 默认行为打开
  if (link.external) {
    return;
  }

  // 站内路径阻止整页刷新，使用 Nuxt SPA 导航保留应用状态
  event.preventDefault();
  void navigateTo(link.url);
}
</script>

<template>
  <main class="min-h-[calc(100dvh-4rem)]">
    <div
      class="mx-auto grid max-w-6xl gap-6 px-4 py-6 sm:px-6 lg:px-8"
    >
      <!-- 顶部品牌概览横幅：展示项目简介、开源仓库外链及返回首页按钮 -->
      <section class="bento-card grid gap-5 p-6 sm:p-8">
        <span
          class="inline-flex w-fit items-center gap-1.5 rounded-full bg-[var(--primary-soft)] px-3 py-1 text-[11px] font-semibold text-primary"
        >
          <Bot class="h-3.5 w-3.5" />
          {{ t('about.badge') }}
        </span>

        <div
          class="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between"
        >
          <div class="max-w-3xl grid gap-3">
            <h1
              class="text-3xl font-semibold tracking-tight sm:text-4xl"
            >
              {{ t('about.title') }}
            </h1>
            <p class="text-sm leading-7 text-muted-foreground sm:text-base">
              {{ t('about.description') }}
            </p>
          </div>

          <div class="flex flex-wrap gap-2">
            <Button as-child class="pressable h-10 rounded-full px-5 shadow-none">
              <a
                :href="repositoryUrl"
                target="_blank"
                rel="noreferrer noopener"
              >
                <Github class="h-4 w-4" />
                {{ t('about.actions.repository') }}
              </a>
            </Button>
            <Button
              variant="secondary"
              as-child
              class="pressable h-10 rounded-full px-5 shadow-none"
            >
              <NuxtLink :to="localePath('/')">
                {{ t('about.actions.backHome') }}
              </NuxtLink>
            </Button>
          </div>
        </div>
      </section>

      <!-- 平台核心功能特性网格；包含子链接的 AI 卡片横向跨全列展示 -->
      <section class="grid gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        <div
          v-for="feature in features"
          :key="feature.title"
          class="bento-card grid gap-3 p-5 transition-colors hover:bg-card/90"
          :class="{ 'sm:col-span-2 xl:col-span-4': feature.links }"
        >
          <div class="flex items-center gap-3">
            <span
              class="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl"
              :class="toneIconClassMap[feature.tone]"
            >
              <component :is="feature.icon" class="h-4 w-4" />
            </span>
            <h3 class="text-sm font-semibold tracking-tight">
              {{ feature.title }}
            </h3>
          </div>
          <p class="text-xs leading-6 text-muted-foreground">
            {{ feature.description }}
          </p>
          <div v-if="feature.links" class="flex flex-wrap items-center gap-2">
            <Button
              v-for="link in feature.links"
              :key="link.to"
              as-child
              size="sm"
              variant="secondary"
              class="pressable rounded-full px-4 shadow-none"
            >
              <NuxtLink :to="link.to">{{ link.label }}</NuxtLink>
            </Button>
          </div>
        </div>
      </section>

      <!-- 下半区双栏：左侧为相关链接卡片，右侧为各端版本与构建号清单 -->
      <section
        class="grid gap-6 lg:grid-cols-[minmax(0,1.35fr)_minmax(320px,0.65fr)]"
      >
        <div class="grid gap-3.5">
          <div class="grid gap-1 px-1">
            <h2 class="text-base font-semibold tracking-tight">
              {{ t('about.links.title') }}
            </h2>
            <p class="text-xs text-muted-foreground">
              {{ t('about.links.description') }}
            </p>
          </div>

          <div class="grid gap-3.5 sm:grid-cols-2">
            <a
              v-for="link in relatedLinks"
              :key="link.title"
              :href="link.url"
              :target="link.external ? '_blank' : undefined"
              :rel="
                link.external ? 'noreferrer noopener' : undefined
              "
              class="bento-card pressable group grid gap-3 p-5 text-card-foreground transition-colors hover:bg-secondary/60"
              @click="handleRelatedLinkClick(link, $event)"
            >
              <div class="flex items-start justify-between gap-3">
                <span
                  class="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl"
                  :class="toneIconClassMap[link.tone]"
                >
                  <component :is="link.icon" class="h-4 w-4" />
                </span>
                <ArrowUpRight
                  class="h-4 w-4 text-muted-foreground transition-transform duration-200 ease-[var(--ease-spring)] group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
                />
              </div>
              <div class="grid gap-1">
                <h3 class="text-sm font-semibold tracking-tight">
                  {{ link.title }}
                </h3>
                <p class="text-xs leading-6 text-muted-foreground">
                  {{ link.description }}
                </p>
              </div>
            </a>
          </div>
        </div>

        <div
          class="bento-card grid h-fit gap-4 p-5"
        >
          <div class="grid gap-1">
            <h2 class="text-base font-semibold tracking-tight">
              {{ t('about.versions.title') }}
            </h2>
            <p class="text-xs text-muted-foreground">
              {{ t('about.versions.description') }}
            </p>
          </div>
          <div class="grid gap-3">
            <div
              v-for="item in versions"
              :key="item.label"
              class="bento-tile grid gap-3 p-3.5"
            >
              <div class="flex items-start justify-between gap-3">
                <div class="grid gap-0.5">
                  <p class="text-sm font-semibold tracking-tight">
                    {{ item.label }}
                  </p>
                  <p class="text-[11px] text-muted-foreground">
                    {{ item.config.serviceName }}
                  </p>
                </div>
                <span
                  class="inline-flex items-center gap-1 rounded-full bg-[var(--primary-soft)] px-2.5 py-0.5 text-[11px] font-semibold tabular-nums text-primary"
                >
                  v{{ item.config.version }}
                </span>
              </div>
              <dl class="grid grid-cols-2 gap-3 text-xs">
                <div class="grid gap-0.5">
                  <dt class="text-[11px] text-muted-foreground">
                    {{ t('about.versions.build') }}
                  </dt>
                  <dd class="font-medium tabular-nums">
                    {{ item.config.buildNumber }}
                  </dd>
                </div>
                <div class="grid gap-0.5">
                  <dt class="text-[11px] text-muted-foreground">
                    {{ t('about.versions.releaseDate') }}
                  </dt>
                  <dd class="font-medium tabular-nums">
                    {{ releaseDateLabel(item.config.releaseDate) }}
                  </dd>
                </div>
              </dl>
            </div>
          </div>
        </div>
      </section>
    </div>
  </main>
</template>
