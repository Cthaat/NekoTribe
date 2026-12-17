<script setup lang="ts">
import { Check, MessageSquarePlus, RefreshCw, Send } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';
import SpringSegmentedControl from '@/components/motion/SpringSegmentedControl.vue';
import {
  v2CreateFeedback,
  v2ListMyFeedback,
  type FeedbackCategory,
  type V2UserFeedbackRecord
} from '@/api/v2/feedback';
import { usePreferenceStore } from '@/stores/user';
import { authQueueFor } from '@/services/auth-request-queue';

const { t } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const pref = usePreferenceStore();
const auth = authQueueFor(useNuxtApp());

const category = ref<FeedbackCategory>('bug');
const subject = ref('');
const message = ref('');
const submitting = ref(false);
const submittedFlash = ref(false);
const loadingHistory = ref(false);
const history = ref<V2UserFeedbackRecord[]>([]);
let flashTimer: ReturnType<typeof setTimeout> | null = null;
let loadAbort: AbortController | null = null;

const categoryOptions = computed(() => [
  { value: 'bug', label: t('about.feedbackForm.categories.bug') },
  { value: 'feature', label: t('about.feedbackForm.categories.feature') },
  { value: 'ux', label: t('about.feedbackForm.categories.ux') },
  { value: 'other', label: t('about.feedbackForm.categories.other') }
]);

const canSubmit = computed(() => {
  const s = subject.value.trim();
  const m = message.value.trim();
  return pref.isLoggedIn && !submitting.value && Array.from(s).length >= 1 && Array.from(m).length >= 5;
});

function statusLabel(status: V2UserFeedbackRecord['status']): string {
  if (status === 'resolved') return t('about.feedbackForm.statuses.resolved');
  if (status === 'acknowledged') return t('about.feedbackForm.statuses.acknowledged');
  return t('about.feedbackForm.statuses.open');
}

function categoryLabel(cat: FeedbackCategory): string {
  return t(`about.feedbackForm.categories.${cat}`);
}

async function loadHistory(): Promise<void> {
  loadAbort?.abort();
  if (!pref.isLoggedIn || auth.isIdentityChanging) {
    history.value = [];
    return;
  }
  const controller = new AbortController();
  loadAbort = controller;
  const rev = auth.revision;
  loadingHistory.value = true;
  try {
    const result = await v2ListMyFeedback(1, 10, controller.signal);
    if (controller.signal.aborted || auth.revision !== rev) return;
    history.value = result.items;
  } catch {
    if (!controller.signal.aborted && auth.revision === rev) {
      history.value = [];
    }
  } finally {
    if (!controller.signal.aborted) loadingHistory.value = false;
  }
}

async function handleSubmit(): Promise<void> {
  if (!canSubmit.value || auth.isIdentityChanging) return;
  submitting.value = true;
  const rev = auth.revision;
  try {
    const created = await v2CreateFeedback({
      category: category.value,
      subject: subject.value.trim(),
      message: message.value.trim(),
      page_path: route.fullPath.slice(0, 255),
      client_platform: 'web'
    });
    if (auth.revision !== rev) return;
    history.value = [created, ...history.value];
    subject.value = '';
    message.value = '';
    submittedFlash.value = true;
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      submittedFlash.value = false;
    }, 2200);
    toast.success(t('about.feedbackForm.submitSuccess'));
  } catch {
    if (auth.revision === rev) toast.error(t('about.feedbackForm.submitFailed'));
  } finally {
    submitting.value = false;
  }
}

watch(
  () => (pref.isLoggedIn ? pref.preferences.user.id : 0),
  () => {
    void loadHistory();
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  loadAbort?.abort();
  if (flashTimer) clearTimeout(flashTimer);
});
</script>

<template>
  <section id="in-app-feedback" class="space-y-4">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="space-y-1">
        <h2 class="font-editorial text-xl font-medium tracking-[-0.015em] text-foreground">
          {{ t('about.feedbackForm.title') }}
        </h2>
        <p class="text-xs text-muted-foreground">
          {{ t('about.feedbackForm.description') }}
        </p>
      </div>
      <Button
        v-if="pref.isLoggedIn"
        variant="outline"
        size="sm"
        class="gap-1.5 shadow-none"
        :disabled="loadingHistory"
        @click="loadHistory"
      >
        <RefreshCw class="size-3.5" :class="{ 'animate-spin': loadingHistory }" aria-hidden="true" />
        {{ t('common.refresh') }}
      </Button>
    </div>

    <div class="grid grid-cols-1 overflow-hidden rounded-xl border border-border bg-card divide-y divide-border lg:grid-cols-5 lg:divide-x lg:divide-y-0">
      <div class="space-y-4 p-5 lg:col-span-3">
        <template v-if="pref.isLoggedIn">
          <div class="space-y-2">
            <label class="text-xs font-medium text-foreground">
              {{ t('about.feedbackForm.categoryLabel') }}
            </label>
            <div>
              <SpringSegmentedControl
                v-model="category"
                :options="categoryOptions"
                :aria-label="t('about.feedbackForm.categoryLabel')"
              />
            </div>
          </div>

          <div class="space-y-1.5">
            <div class="flex items-center justify-between text-xs">
              <label for="feedback-subject" class="font-medium text-foreground">
                {{ t('about.feedbackForm.subjectLabel') }}
              </label>
              <span class="tabular-nums text-[11px] text-muted-foreground">
                {{ Array.from(subject.trim()).length }}/120
              </span>
            </div>
            <Input
              id="feedback-subject"
              v-model="subject"
              maxlength="120"
              :placeholder="t('about.feedbackForm.subjectPlaceholder')"
              class="shadow-none"
            />
          </div>

          <div class="space-y-1.5">
            <div class="flex items-center justify-between text-xs">
              <label for="feedback-message" class="font-medium text-foreground">
                {{ t('about.feedbackForm.messageLabel') }}
              </label>
              <span class="tabular-nums text-[11px] text-muted-foreground">
                {{ Array.from(message.trim()).length }}/2000
              </span>
            </div>
            <Textarea
              id="feedback-message"
              v-model="message"
              rows="4"
              maxlength="2000"
              :placeholder="t('about.feedbackForm.messagePlaceholder')"
              class="resize-y shadow-none"
            />
          </div>

          <div class="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              class="gap-1.5 shadow-none"
              :disabled="!canSubmit"
              @click="handleSubmit"
            >
              <Check v-if="submittedFlash" class="size-3.5" aria-hidden="true" />
              <Send v-else class="size-3.5" aria-hidden="true" />
              {{ submitting ? t('about.feedbackForm.submitting') : (submittedFlash ? t('about.feedbackForm.submitted') : t('about.feedbackForm.submit')) }}
            </Button>
          </div>
        </template>

        <div v-else class="flex flex-col items-start justify-center gap-3 py-6">
          <MessageSquarePlus class="size-5 text-muted-foreground" aria-hidden="true" />
          <p class="text-sm text-muted-foreground">
            {{ t('about.feedbackForm.signInPrompt') }}
          </p>
          <Button as-child variant="outline" size="sm" class="shadow-none">
            <NuxtLink :to="localePath('/auth/login')">
              {{ t('auth.login.loginButton') }}
            </NuxtLink>
          </Button>
        </div>
      </div>

      <div class="flex flex-col p-5 lg:col-span-2">
        <div class="mb-3 flex items-center justify-between">
          <h3 class="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
            {{ t('about.feedbackForm.historyTitle') }}
          </h3>
          <span class="text-xs tabular-nums text-muted-foreground">
            {{ history.length }}
          </span>
        </div>

        <div v-if="loadingHistory" class="space-y-2.5">
          <Skeleton v-for="i in 3" :key="i" class="h-14 w-full rounded-lg" />
        </div>

        <p v-else-if="history.length === 0" class="py-6 text-xs text-muted-foreground">
          {{ t('about.feedbackForm.historyEmpty') }}
        </p>

        <ul v-else class="divide-y divide-border">
          <li
            v-for="item in history"
            :key="item.feedback_id"
            class="space-y-1 py-2.5 first:pt-0 last:pb-0"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="truncate text-xs font-medium text-foreground">
                {{ item.subject }}
              </span>
              <span class="shrink-0 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                {{ statusLabel(item.status) }}
              </span>
            </div>
            <p class="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
              {{ item.message }}
            </p>
            <div class="flex items-center gap-2 text-[10px] tabular-nums text-muted-foreground">
              <span>{{ categoryLabel(item.category) }}</span>
              <span>·</span>
              <span>{{ item.created_at.slice(0, 10) }}</span>
            </div>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>
