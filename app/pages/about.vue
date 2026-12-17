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

interface VersionConfig {
  serviceName: string;
  version: string;
  tag: string;
  releaseDate: string;
  buildNumber: string;
}

interface FeatureCard {
  title: string;
  description: string;
  icon: LucideIcon;
  links?: { label: string; to: string }[];
}

interface RelatedLink {
  title: string;
  description: string;
  url: string;
  external: boolean;
  icon: LucideIcon;
}

interface VersionCard {
  label: string;
  config: VersionConfig;
}

const { t } = useAppLocale();
const localePath = useLocalePath();

const repositoryUrl = 'https://github.com/Cthaat/NekoTribe';
const issuesUrl = `${repositoryUrl}/issues`;
const docsUrl = `${repositoryUrl}/tree/master/docs`;

const features = computed<FeatureCard[]>(() => [
  {
    title: t('about.features.social.title'),
    description: t('about.features.social.description'),
    icon: Sparkles
  },
  {
    title: t('about.features.groups.title'),
    description: t('about.features.groups.description'),
    icon: Users
  },
  {
    title: t('about.features.realtime.title'),
    description: t('about.features.realtime.description'),
    icon: MessageSquare
  },
  {
    title: t('about.features.safety.title'),
    description: t('about.features.safety.description'),
    icon: ShieldCheck
  },
  {
    title: t('about.features.ai.title'),
    description: t('about.features.ai.description'),
    icon: Bot,
    links: [
      { label: t('aiKnowledge.title'), to: localePath('/ai/knowledge') },
      { label: t('aiWriting.title'), to: localePath('/ai/writing') }
    ]
  }
]);

const relatedLinks = computed<RelatedLink[]>(() => [
  {
    title: t('about.links.repository.title'),
    description: t('about.links.repository.description'),
    url: repositoryUrl,
    external: true,
    icon: Github
  },
  {
    title: t('about.links.docs.title'),
    description: t('about.links.docs.description'),
    url: docsUrl,
    external: true,
    icon: BadgeCheck
  },
  {
    title: t('about.links.feedback.title'),
    description: t('about.links.feedback.description'),
    url: issuesUrl,
    external: true,
    icon: RadioTower
  },
  {
    title: t('about.links.groups.title'),
    description: t('about.links.groups.description'),
    url: localePath('/groups/discover'),
    external: false,
    icon: Users
  }
]);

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

function releaseDateLabel(value: string): string {
  return value
    ? value.slice(0, 10)
    : t('about.versions.unknown');
}

function handleRelatedLinkClick(
  link: RelatedLink,
  event: MouseEvent
): void {
  if (link.external) {
    return;
  }

  event.preventDefault();
  void navigateTo(link.url);
}
</script>

<template>
  <main class="min-h-0 flex-1">
    <div class="mx-auto max-w-5xl space-y-12 px-4 py-8 sm:px-6 lg:px-8">
      <!-- Editorial Hero -->
      <section class="flex flex-col gap-6 border-b border-border pb-8 lg:flex-row lg:items-end lg:justify-between">
        <div class="max-w-2xl space-y-3">
          <p class="inline-flex items-center gap-1.5 text-xs font-medium tracking-[0.02em] text-muted-foreground">
            <Bot class="size-3.5" aria-hidden="true" />
            <span>{{ t('about.badge') }}</span>
          </p>
          <h1 class="font-editorial text-3xl font-medium leading-[1.16] tracking-[-0.02em] text-foreground sm:text-[40px]">
            {{ t('about.title') }}
          </h1>
          <p class="text-[15px] leading-relaxed text-muted-foreground">
            {{ t('about.description') }}
          </p>
        </div>

        <div class="flex flex-wrap gap-2">
          <Button as-child size="default">
            <a
              :href="repositoryUrl"
              target="_blank"
              rel="noreferrer noopener"
            >
              <Github class="h-4 w-4" aria-hidden="true" />
              {{ t('about.actions.repository') }}
            </a>
          </Button>
          <Button variant="outline" as-child size="default" class="shadow-none">
            <NuxtLink :to="localePath('/')">
              {{ t('about.actions.backHome') }}
            </NuxtLink>
          </Button>
        </div>
      </section>

      <!-- Shared 1px Hairline Capabilities Grid -->
      <section class="bento-card overflow-hidden !rounded-lg !shadow-none">
        <div class="grid divide-y divide-border sm:grid-cols-2 sm:divide-x xl:grid-cols-4">
          <article
            v-for="feature in features.filter(item => !item.links)"
            :key="feature.title"
            class="flex flex-col gap-2.5 p-6"
          >
            <div class="flex items-center gap-2.5">
              <span class="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted/50 text-foreground">
                <component :is="feature.icon" class="size-4" aria-hidden="true" />
              </span>
              <h2 class="text-sm font-medium tracking-tight text-foreground">
                {{ feature.title }}
              </h2>
            </div>
            <p class="text-[13px] leading-relaxed text-muted-foreground">
              {{ feature.description }}
            </p>
          </article>
        </div>

        <article
          v-for="feature in features.filter(item => item.links)"
          :key="feature.title"
          class="flex flex-col justify-between gap-4 border-t border-border bg-muted/25 p-6 sm:flex-row sm:items-center"
        >
          <div class="max-w-2xl space-y-1.5">
            <div class="flex items-center gap-2.5">
              <span class="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-background text-foreground">
                <component :is="feature.icon" class="size-4" aria-hidden="true" />
              </span>
              <h2 class="text-sm font-medium tracking-tight text-foreground">
                {{ feature.title }}
              </h2>
            </div>
            <p class="text-[13px] leading-relaxed text-muted-foreground">
              {{ feature.description }}
            </p>
          </div>
          <div class="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              v-for="link in feature.links"
              :key="link.to"
              as-child
              size="sm"
              variant="outline"
              class="shadow-none"
            >
              <NuxtLink :to="link.to">{{ link.label }}</NuxtLink>
            </Button>
          </div>
        </article>
      </section>

      <!-- Related Links + Hairline Version Ledger -->
      <section class="grid gap-8 lg:grid-cols-[minmax(0,1.35fr)_minmax(300px,0.65fr)]">
        <div class="space-y-4">
          <div class="space-y-1">
            <h2 class="font-editorial text-xl font-medium tracking-[-0.015em] text-foreground">
              {{ t('about.links.title') }}
            </h2>
            <p class="text-xs text-muted-foreground">
              {{ t('about.links.description') }}
            </p>
          </div>

          <div class="grid overflow-hidden rounded-lg border border-border bg-background divide-y divide-border sm:grid-cols-2 sm:divide-x">
            <a
              v-for="link in relatedLinks"
              :key="link.title"
              :href="link.url"
              :target="link.external ? '_blank' : undefined"
              :rel="link.external ? 'noreferrer noopener' : undefined"
              class="group flex flex-col gap-2.5 p-5 text-card-foreground transition-colors duration-[var(--dur-fast)] hover:bg-muted/40"
              @click="handleRelatedLinkClick(link, $event)"
            >
              <div class="flex items-start justify-between gap-3">
                <span class="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted/50 text-foreground">
                  <component :is="link.icon" class="size-4" aria-hidden="true" />
                </span>
                <ArrowUpRight
                  class="size-4 text-muted-foreground transition-transform duration-[var(--dur-fast)] ease-[var(--ease-emphasized)] group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
                  aria-hidden="true"
                />
              </div>
              <div class="space-y-1">
                <h3 class="text-sm font-medium tracking-tight text-foreground">
                  {{ link.title }}
                </h3>
                <p class="text-xs leading-relaxed text-muted-foreground">
                  {{ link.description }}
                </p>
              </div>
            </a>
          </div>
        </div>

        <div class="space-y-4">
          <div class="space-y-1">
            <h2 class="font-editorial text-xl font-medium tracking-[-0.015em] text-foreground">
              {{ t('about.versions.title') }}
            </h2>
            <p class="text-xs text-muted-foreground">
              {{ t('about.versions.description') }}
            </p>
          </div>

          <div class="bento-tile overflow-hidden !rounded-lg !bg-background divide-y divide-border">
            <div
              v-for="item in versions"
              :key="item.label"
              class="space-y-2.5 p-4"
            >
              <div class="flex items-start justify-between gap-3">
                <div class="space-y-0.5">
                  <p class="text-sm font-medium tracking-tight text-foreground">
                    {{ item.label }}
                  </p>
                  <p class="font-mono text-[11px] text-muted-foreground">
                    {{ item.config.serviceName }}
                  </p>
                </div>
                <span class="inline-flex items-center rounded border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium tabular-nums text-foreground">
                  v{{ item.config.version }}
                </span>
              </div>
              <dl class="grid grid-cols-2 gap-3 text-xs">
                <div class="space-y-0.5">
                  <dt class="text-[11px] text-muted-foreground">
                    {{ t('about.versions.build') }}
                  </dt>
                  <dd class="font-medium tabular-nums text-foreground">
                    {{ item.config.buildNumber }}
                  </dd>
                </div>
                <div class="space-y-0.5">
                  <dt class="text-[11px] text-muted-foreground">
                    {{ t('about.versions.releaseDate') }}
                  </dt>
                  <dd class="font-medium tabular-nums text-foreground">
                    {{ releaseDateLabel(item.config.releaseDate) }}
                  </dd>
                </div>
              </dl>
            </div>
          </div>
        </div>
      </section>

      <UserFeedbackSection />
    </div>
  </main>
</template>
