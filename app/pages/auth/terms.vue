<!--
  服务条款页（独立无侧栏布局）。
  支持两种展示模式：
  1. 条款引用模式（URL 含 ?citation 参数）：按 app.config 中的公开条款索引解析对应章节并渲染精简引用卡片；
  2. 完整条款模式：展示多语言服务条款目录、正文章节、违规行为警示、常见问题折叠面板及返回注册页按钮。
-->
<script setup lang="ts">
definePageMeta({
  layout: false
});
import { Separator } from '@/components/ui/separator';
import {
  Alert,
  AlertDescription,
  AlertTitle
} from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from '@/components/ui/accordion';
import { AlertTriangle, FileText } from 'lucide-vue-next';
import ColorModeIcon from '@/components/ColorModeIcon.vue';
import LanguageTriggerIcon from '@/components/LanguageTriggerIcon.vue';
import { resolvePublicTermsReference } from '@/utils/public-terms-reference';

// 读取多语言、当前路由与全局公开条款引用映射
const { t, locale } = useAppLocale();
const route = useRoute();
const { publicTermsReferences } = useAppConfig();
// 当查询参数包含 citation 时进入单项条款引用视图，否则渲染完整条款正文
const citing = computed(() => Object.hasOwn(route.query, 'citation'));
const citedSection = computed(() => resolvePublicTermsReference(
  publicTermsReferences, route.query.citation, locale.value
));

// 2. 使用 useLocalePath 来处理路由
const localePath = useLocalePath();

// 2. 为目录和 FAQ 定义数据 (在实际应用中，这些也可以来自 props 或 API)
const tocItems = [
  {
    id: '#acceptance',
    titleKey: 'auth.terms.toc.acceptance'
  },
  {
    id: '#accounts',
    titleKey: 'auth.terms.toc.accounts'
  },
  { id: '#conduct', titleKey: 'auth.terms.toc.conduct' },
  {
    id: '#termination',
    titleKey: 'auth.terms.toc.termination'
  },
  { id: '#faq', titleKey: 'auth.terms.toc.faq' }
];

// 将目录项中的锚点 href（如 '#acceptance'）去掉前导 '#' 作为对应 section 的 DOM id
function tocSectionId(index: number): string {
  return tocItems[index]?.id.substring(1) ?? '';
}

// 常见问题手风琴条目配置（使用 i18n 键延迟翻译）
const faqItems = [
  {
    value: 'faq-1',
    questionKey: 'auth.terms.faq.q1.question',
    answerKey: 'auth.terms.faq.q1.answer'
  },
  {
    value: 'faq-2',
    questionKey: 'auth.terms.faq.q2.question',
    answerKey: 'auth.terms.faq.q2.answer'
  },
  {
    value: 'faq-3',
    questionKey: 'auth.terms.faq.q3.question',
    answerKey: 'auth.terms.faq.q3.answer'
  }
];
</script>

<template>
  <!-- 模式一：携带 ?citation 参数时的单节条款引用视图（无匹配时展示不可用提示） -->
  <main v-if="citing" class="mx-auto w-full max-w-4xl p-4 sm:p-8">
    <article v-if="citedSection" :id="citedSection.href.split('#')[1]" class="grid gap-4 rounded-xl border bg-card p-4 sm:p-8">
      <h1 class="text-2xl font-semibold">{{ citedSection.title }}</h1>
      <p v-for="(block, index) in citedSection.blocks" :key="index" class="text-sm leading-relaxed">
        {{ block }}
      </p>
    </article>
    <p v-else role="status" class="rounded-xl border bg-card p-4 sm:p-8">
      {{ t('auth.terms.citationUnavailable') }}
    </p>
  </main>
  <div v-else class="mx-auto w-full max-w-4xl overflow-x-clip p-3 sm:p-4 md:p-8">
    <!-- 模式二：完整服务条款阅读视图 -->
    <article
      class="rounded-xl border border-border/60 bg-card shadow-none"
    >
      <!-- 条款页眉：标题、语言与明暗主题切换、最后更新日期 -->
      <header class="px-4 py-5 sm:px-8 sm:py-6">
        <div class="flex items-start justify-between gap-3">
          <div class="flex min-w-0 items-center gap-3">
            <span
              class="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary ring-1 ring-primary/20"
            >
              <FileText class="h-5 w-5" />
            </span>
            <div class="min-w-0">
              <h1 class="text-2xl font-semibold tracking-tight sm:text-3xl">
                {{ t('auth.terms.title') }}
              </h1>
              <p class="mt-1 text-sm text-muted-foreground">
                {{ t('auth.terms.description') }}
              </p>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <LanguageTriggerIcon />
            <ColorModeIcon />
          </div>
        </div>
        <p class="mt-3 text-[11px] text-muted-foreground">
          {{ t('auth.terms.lastUpdated') }}: 2025.7.16
        </p>
      </header>

      <Separator />

      <div class="grid gap-8 px-4 py-6 sm:px-8 sm:py-8">
        <!-- 页内章节锚点目录 -->
        <nav
          class="rounded-lg border border-border/60 bg-muted/30 p-4"
        >
          <h3 class="mb-2 text-sm font-semibold tracking-tight">
            {{ t('auth.terms.toc.title') }}
          </h3>
          <ul class="grid gap-1 text-sm">
            <li v-for="item in tocItems" :key="item.id">
              <a
                :href="item.id"
                class="inline-flex items-center gap-1.5 text-muted-foreground transition hover:text-foreground hover:underline"
              >
                <span class="text-primary">→</span>
                {{ t(item.titleKey) }}
              </a>
            </li>
          </ul>
        </nav>

        <!-- 正文条款章节：接受条款、账号责任、行为规范（含禁止事项警示）、条款终止与 FAQ -->
        <article class="grid gap-8">
          <section :id="tocSectionId(0)">
            <h2
              class="mb-4 border-b border-border/60 pb-2 text-xl font-semibold tracking-tight sm:text-2xl"
            >
              {{ t('auth.terms.sections.acceptance.title') }}
            </h2>
            <p class="text-sm leading-relaxed text-muted-foreground">
              {{ t('auth.terms.sections.acceptance.content') }}
            </p>
          </section>

          <section :id="tocSectionId(1)">
            <h2
              class="mb-4 border-b border-border/60 pb-2 text-xl font-semibold tracking-tight sm:text-2xl"
            >
              {{ t('auth.terms.sections.accounts.title') }}
            </h2>
            <p class="text-sm leading-relaxed text-muted-foreground">
              {{ t('auth.terms.sections.accounts.content') }}
            </p>
          </section>

          <section :id="tocSectionId(2)">
            <h2
              class="mb-4 border-b border-border/60 pb-2 text-xl font-semibold tracking-tight sm:text-2xl"
            >
              {{ t('auth.terms.sections.conduct.title') }}
            </h2>
            <p class="mb-4 text-sm leading-relaxed text-muted-foreground">
              {{ t('auth.terms.sections.conduct.content') }}
            </p>

            <Alert variant="destructive">
              <AlertTriangle class="h-4 w-4" />
              <AlertTitle>{{
                t('auth.terms.sections.conduct.alertTitle')
              }}</AlertTitle>
              <AlertDescription>
                <ul class="mt-2 list-disc space-y-1 pl-5">
                  <li>
                    {{ t('auth.terms.sections.conduct.prohibited.item1') }}
                  </li>
                  <li>
                    {{ t('auth.terms.sections.conduct.prohibited.item2') }}
                  </li>
                  <li>
                    {{ t('auth.terms.sections.conduct.prohibited.item3') }}
                  </li>
                </ul>
              </AlertDescription>
            </Alert>
          </section>

          <section :id="tocSectionId(3)">
            <h2
              class="mb-4 border-b border-border/60 pb-2 text-xl font-semibold tracking-tight sm:text-2xl"
            >
              {{ t('auth.terms.sections.termination.title') }}
            </h2>
            <p class="text-sm leading-relaxed text-muted-foreground">
              {{ t('auth.terms.sections.termination.content') }}
            </p>
          </section>

          <section :id="tocSectionId(4)">
            <h2
              class="mb-4 border-b border-border/60 pb-2 text-xl font-semibold tracking-tight sm:text-2xl"
            >
              5. {{ t('auth.terms.faq.title') }}
            </h2>
            <p class="mb-4 text-sm leading-relaxed text-muted-foreground">
              {{ t('auth.terms.faq.description') }}
            </p>
            <Separator class="my-4" />
            <Accordion type="single" collapsible class="w-full">
              <AccordionItem
                v-for="faq in faqItems"
                :key="faq.value"
                :value="faq.value"
              >
                <AccordionTrigger>{{ t(faq.questionKey) }}</AccordionTrigger>
                <AccordionContent class="text-sm leading-relaxed">
                  {{ t(faq.answerKey) }}
                </AccordionContent>
              </AccordionItem>
            </Accordion>
            <div class="mt-6 flex justify-center">
              <Button
                class="h-9 rounded-md shadow-xs"
                @click="$router.push(localePath('auth-sign-up'))"
              >
                {{ t('auth.terms.registerButton') }}
              </Button>
            </div>
          </section>
        </article>
      </div>
    </article>
  </div>
</template>
