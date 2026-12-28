<script setup lang="ts">
import { resolveApiRequestBase } from '@/utils/apiBase';
import { readShareSummary, shareOrigin, type ShareTarget } from '@/utils/public-share';

const { target } = defineProps<{ target: ShareTarget }>();
const { t, locale } = useAppLocale();
const localePath = useLocalePath();
const config = useRuntimeConfig();
const origin = shareOrigin(config.public.siteUrl, useRequestURL().origin);
const canonical = origin + localePath(target.path);
const login = useRouter().resolve({ path: localePath('auth-login'), query: { share: target.path } }).href;

if (import.meta.server) {
  useResponseHeader('Cache-Control').value = 'private, no-store';
  useResponseHeader('Vary').value = 'Cookie, Authorization, Accept-Encoding';
}

// Fetch only the anonymous projection, without the visitor's cookies or token.
// Use the SSR result for hydration only. A later visit must recheck visibility.
const key = 'public-share:' + locale.value + ':' + target.path;
const { data } = await useAsyncData(key, async () => {
  try {
    const response = await $fetch<unknown>('/api/v2/public/og-meta', {
      baseURL: resolveApiRequestBase(config, import.meta.server) || undefined,
      query: { type: target.type, id: target.id },
      credentials: 'omit',
      cache: 'no-store',
      retry: 0,
      timeout: 5000,
      redirect: 'error'
    });
    const summary = readShareSummary(response, target);
    return { status: summary ? 200 : 503, summary };
  } catch (error: unknown) {
    const missing = error instanceof Error && 'statusCode' in error && error.statusCode === 404;
    return { status: missing ? 404 : 503, summary: null };
  }
}, {
  getCachedData: (cacheKey, app) => app.isHydrating ? app.payload.data[cacheKey] : undefined
});

const summary = computed(() => data.value?.summary);
if (import.meta.server && !summary.value) {
  setResponseStatus(data.value?.status === 404 ? 404 : 503);
}

const title = computed(() => summary.value?.title ?? t('publicShare.unavailable'));
const description = computed(() => summary.value?.description ??
  t(data.value?.status === 404 ? 'publicShare.hidden' : 'publicShare.retry'));
const image = origin + '/icon.png';
// Unhead quotes attribute values but leaves angle brackets literal on SSR.
// Keep the visible excerpt verbatim and encode the HTML attributes only.
function attributeText(value: string): string {
  return import.meta.server
    ? value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    : value;
}
const metaTitle = computed(() => attributeText(title.value));
const metaDescription = computed(() => attributeText(description.value));
useSeoMeta({
  title,
  description: metaDescription,
  ogTitle: metaTitle,
  ogDescription: metaDescription,
  ogUrl: canonical,
  ogImage: image,
  ogSiteName: 'NekoTribe',
  twitterTitle: metaTitle,
  twitterDescription: metaDescription,
  twitterImage: image,
  twitterCard: 'summary',
  robots: summary.value ? 'noarchive' : 'noindex, noarchive',
  referrer: 'no-referrer'
});
useHead({
  link: summary.value ? [{ rel: 'canonical', href: canonical }] : []
});
</script>

<template>
  <main class="grid min-h-dvh place-items-center bg-background px-5 py-12 text-foreground">
    <article
      class="w-full max-w-xl space-y-6 overflow-hidden rounded-3xl border bg-card p-7 text-card-foreground shadow-sm sm:p-10"
      data-public-share
    >
      <div class="flex items-center gap-3 text-sm font-semibold">
        <img :src="image" alt="" width="36" height="36" class="rounded-xl" />
        NekoTribe
        <span v-if="summary" class="ml-auto text-xs font-normal text-muted-foreground">
          {{ t('publicShare.preview') }}
        </span>
      </div>
      <div class="space-y-3 break-words">
        <h1 class="text-2xl font-semibold tracking-tight">{{ title }}</h1>
        <p class="whitespace-pre-line leading-7 text-muted-foreground">{{ description }}</p>
      </div>
      <a
        :href="login"
        class="inline-flex min-h-11 items-center rounded-full bg-primary px-5 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-offset-4"
      >{{ t('publicShare.login') }}</a>
    </article>
  </main>
</template>
