<script lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import type { SandboxAction, SandboxView } from '../../../server/services/billing/subscription-state-machine';

// Each page owns its snapshot. Never put membership or invoice data in a shared cache.
export function useBillingSandbox() {
  const auth = authQueueFor(useNuxtApp());
  const store = usePreferenceStore();
  const account = () => store.preferences.user.id;
  const sandbox = ref<SandboxView | null>(null);
  const busy = ref(false);
  const failed = ref(false);
  let mounted = false;
  let request: AbortController | undefined;
  let unsubscribe: (() => void) | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  function reset() {
    request?.abort();
    request = undefined;
    clearTimeout(expiry);
    sandbox.value = null;
    busy.value = failed.value = false;
  }

  function reload() {
    reset();
    if (mounted && account() > 0 && !auth.isIdentityChanging) void update('status');
  }

  async function update(action: SandboxAction | 'status') {
    const owner = account();
    if (busy.value || !mounted || auth.isIdentityChanging || !owner) return;
    const revision = auth.revision;
    const job = new AbortController();
    request = job;
    const current = () => request === job && !job.signal.aborted && account() === owner &&
      auth.revision === revision && !auth.isIdentityChanging;
    const headers = new Headers({ 'x-neko-billing-account': String(owner) });
    if (action !== 'status' && sandbox.value?.order) headers.set('x-neko-billing-order', sandbox.value.order.id);
    busy.value = true;
    failed.value = false;
    try {
      const response = await fetch('/api/billing/sandbox/' + action, {
        method: action === 'status' ? 'GET' : 'POST', headers, signal: job.signal,
        credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      });
      if (!current()) return;
      if ([401, 403, 404, 501].includes(response.status)) {
        reset();
        return;
      }
      if (!response.ok) throw new Error('Sandbox unavailable');
      const data: SandboxView = await response.json();
      if (!current()) return;
      if (data?.sandbox !== true || !data.plans || !['Free', 'Pro'].includes(data.quota?.plan) ||
        !Array.isArray(data.invoices) || data.invoices.some(invoice =>
          !/^SB-[a-f0-9]{8}$/.test(invoice.reference) || invoice.amount !== 0 || !Number.isFinite(invoice.issuedAt))) {
        reset();
        return;
      }
      sandbox.value = data;
      clearTimeout(expiry);
      const end = data.order?.periodEnd;
      if (end && data.order?.status !== 'expired' && data.order?.status !== 'canceled') {
        expiry = setTimeout(reload, Math.min(2_147_000_000, Math.max(1000, end - Date.now())));
      }
    } catch {
      if (current()) failed.value = true;
    } finally {
      if (current()) busy.value = false;
    }
  }

  onMounted(() => {
    mounted = true;
    unsubscribe = auth.subscribe(reload);
    reload();
  });
  watch(account, reload, { flush: 'sync' });
  onBeforeUnmount(() => {
    mounted = false;
    unsubscribe?.();
    reset();
  });
  return { sandbox, busy, failed, update };
}
</script>

<script setup lang="ts">
import { ArrowRight } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import ProLiveUsageLedger from '@/components/pro/ProLiveUsageLedger.vue';

const { t, locale } = useAppLocale();
const localePath = useLocalePath();
const { sandbox, busy, failed, update } = useBillingSandbox();
const zh = computed(() => locale.value === 'zh');
const order = computed(() => sandbox.value?.order);
const status = computed(() => {
  if (!order.value) return 'Free';
  const names = {
    pending_payment: ['等待模拟付款', 'Awaiting simulated payment'],
    active: ['订阅生效中', 'Active'],
    past_due: ['已逾期', 'Past due'],
    cancel_at_period_end: ['已关闭续费，到期结束', 'Renewal off · ends this period'],
    canceled: ['已取消', 'Canceled'],
    expired: ['已到期', 'Expired'],
  };
  return names[order.value.status][zh.value ? 0 : 1];
});
const action = computed(() => {
  switch (order.value?.status) {
    case 'active': return { key: 'cancel', label: zh.value ? '取消自动续费' : 'Turn off renewal' } as const;
    case 'pending_payment': return { key: 'activate', label: zh.value ? '模拟付款并开通' : 'Simulate payment' } as const;
    case 'cancel_at_period_end':
    case 'past_due': return null;
    default: return { key: 'start', label: zh.value ? '创建模拟订单' : 'Create sandbox order' } as const;
  }
});
function formatDate(timestamp: number) {
  return new Date(timestamp).toLocaleDateString(zh.value ? 'zh-CN' : 'en', { dateStyle: 'medium' });
}
</script>

<template>
  <div class="space-y-10 pb-8">
    <ProLiveUsageLedger
      :title="t('account.resources.title')"
      :hero-heading="true"
    />

    <section v-if="sandbox" class="divide-y divide-border rounded-lg border border-border bg-background" aria-labelledby="sandbox-title">
      <div class="flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
        <div class="min-w-0 space-y-2">
          <h2 id="sandbox-title" class="font-editorial text-xl font-medium">
            {{ zh ? 'Pro 订阅沙箱' : 'Pro subscription sandbox' }}
          </h2>
          <p class="text-sm text-muted-foreground">
            {{ zh ? '仅模拟订阅，不会扣费，也不会改变实际用量或 BYOK。' : 'No charges or changes to live usage or BYOK.' }}
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button type="button" variant="outline" class="shadow-none" :disabled="busy" @click="update('status')">
            {{ zh ? '刷新状态' : 'Refresh status' }}
          </Button>
          <Button v-if="action" type="button" :disabled="busy || failed" :variant="action.key === 'cancel' ? 'outline' : 'default'"
            class="shadow-none" @click="update(action.key)">
            {{ action.label }}
          </Button>
        </div>
      </div>
      <div class="space-y-3 p-5 text-sm sm:p-6" role="status" :aria-busy="busy">
        <p class="font-medium">{{ sandbox.quota.plan }} · {{ status }}</p>
        <p v-if="order?.periodStart && order.periodEnd" class="tabular-nums">
          {{ formatDate(order.periodStart) }} – {{ formatDate(order.periodEnd) }}
        </p>
        <p class="text-muted-foreground">
          {{ zh ? '模拟 AI 配额（单位/分钟）' : 'Simulated AI units per minute' }}
          · Free {{ sandbox.plans.Free }} / Pro {{ sandbox.plans.Pro }}
        </p>
        <p v-if="failed">
          {{ zh ? '操作未确认，请刷新订阅状态。' : 'Action unconfirmed. Refresh the subscription status.' }}
        </p>
      </div>
      <div class="space-y-3 p-5 sm:p-6">
        <h3 class="text-sm font-medium">{{ zh ? '模拟发票' : 'Sandbox invoices' }}</h3>
        <p v-if="!sandbox.invoices.length" class="text-sm text-muted-foreground">
          {{ zh ? '模拟付款后将在此显示记录。' : 'Invoices appear here after a simulated payment.' }}
        </p>
        <ul v-else class="divide-y divide-border text-sm tabular-nums">
          <li v-for="invoice in sandbox.invoices" :key="invoice.reference" class="flex flex-wrap items-center gap-3 py-2">
            <span class="font-mono">{{ invoice.reference }}</span>
            <span class="text-muted-foreground">{{ formatDate(invoice.issuedAt) }}</span>
            <span class="ms-auto">{{ zh ? '实付' : 'Charged' }} {{ invoice.amount.toFixed(2) }}</span>
          </li>
        </ul>
      </div>
    </section>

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
