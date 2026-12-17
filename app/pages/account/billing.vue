<script setup lang="ts">
import { ArrowRight } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import ProLiveUsageLedger from '@/components/pro/ProLiveUsageLedger.vue';

const { t } = useAppLocale();
const localePath = useLocalePath();
</script>

<template>
  <div class="space-y-10 pb-8">
    <ProLiveUsageLedger
      :title="t('account.resources.title')"
      :hero-heading="true"
    />

    <section class="grid overflow-hidden rounded-lg border border-border bg-background divide-y divide-border sm:grid-cols-2 sm:divide-x sm:divide-y-0">
      <div class="flex flex-col justify-between gap-4 p-6">
        <div class="space-y-1.5">
          <h3 class="font-editorial text-lg font-medium text-foreground">
            {{ t('account.proPricing.title') }}
          </h3>
          <p class="text-[13px] leading-relaxed text-muted-foreground">
            {{ t('account.proPricing.subtitle') }}
          </p>
        </div>
        <div>
          <Button variant="outline" size="sm" class="shadow-none" as-child>
            <NuxtLink :to="localePath('/account/pro')">
              <span>{{ t('account.pro.actions.viewPlan') }}</span>
              <ArrowRight class="size-3.5" aria-hidden="true" />
            </NuxtLink>
          </Button>
        </div>
      </div>

      <div class="flex flex-col justify-between gap-4 bg-muted/30 p-6">
        <div class="space-y-1.5">
          <h3 class="font-editorial text-lg font-medium text-foreground">
            {{ t('account.proPricing.personal.byok.name') }}
          </h3>
          <p class="text-[13px] leading-relaxed text-muted-foreground">
            {{ t('account.proPricing.personal.byok.priceNote') }}
          </p>
        </div>
        <div>
          <Button variant="default" size="sm" class="shadow-none" as-child>
            <NuxtLink :to="localePath('/account/ai-provider')">
              <span>{{ t('account.proPricing.personal.byok.cta') }}</span>
              <ArrowRight class="size-3.5" aria-hidden="true" />
            </NuxtLink>
          </Button>
        </div>
      </div>
    </section>
  </div>
</template>
