<!--
  群组邀请收件箱页（/groups/invites）：
  展示当前用户收到的待处理群组邀请（支持 ?invite=<id> 从通知直达单条定位），
  提供分页加载、手动刷新以及接受/拒绝邀请响应，接受后提供直达该群帖子流的快捷横幅。
  通过独立的读写 AbortController 与 authQueueFor 订阅保证会话切换时立即中断在途请求并清空敏感数据。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { toast } from 'vue-sonner';
import {
  Clock,
  CheckCircle,
  XCircle,
  Users,
  RefreshCw,
  Inbox
} from 'lucide-vue-next';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import {
  listMyGroupInvites,
  respondGroupInvite
} from '@/services/groups';
import type { GroupInviteView } from '@/types/groups';
import { authQueueFor } from '@/services/auth-request-queue';
import { matchesGroupInviteResponse } from '@/utils/group-invite';
import { notificationTargetId } from '@/utils/post-notification-target';

// 按 fullPath 区分页面实例 key，确保不同 ?invite= 查询参数切换时完整重置页面状态
definePageMeta({ key: route => route.fullPath });

// 若通过通知携带 ?invite=<id> 跳转，仅拉取并聚焦该单条邀请
const inviteId = notificationTargetId(useRoute().query.invite) ?? undefined;

// 邀请列表分页数据、会话失效标记与刚接受群组的快捷入口状态
const invites = ref<GroupInviteView[]>([]);
const isRefreshing = ref(false);
const responding = ref(false);
const hasNext = ref(false);
const total = ref(0);
const failed = ref(false);
const expired = ref(false);
const acceptedGroup = ref<GroupInviteView['group'] | null>(null);
let page = 0;
// 分别持有列表读取与响应提交的 AbortController，以便卸载或身份切换时取消在途请求
let readRequest: AbortController | undefined;
let writeRequest: AbortController | undefined;
let unsubscribe: (() => void) | undefined;
const app = useNuxtApp();
const auth = authQueueFor(app);
const { t } = useAppLocale();
const localePath = useLocalePath();

// 将邀请创建时间格式化为“分钟前 / 小时前 / 天前”的本地化相对文案
function formatTime(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const hours = Math.floor(diff / (1000 * 60 * 60));

  if (hours < 1) {
    const minutes = Math.floor(diff / (1000 * 60));
    return t('time.minutesAgo', { count: Math.max(minutes, 0) });
  }
  if (hours < 24) return t('time.hoursAgo', { count: hours });
  return t('time.daysAgo', { count: Math.floor(hours / 24) });
}

// 计算邀请过期倒计时文案，已超过过期时间时返回“已过期”
function getRemainingTime(expiresAt: string): string {
  const expires = new Date(expiresAt);
  const now = new Date();
  const diff = expires.getTime() - now.getTime();

  if (diff <= 0) return t('groups.invites.expired');

  const days = Math.floor(diff / (1000 * 60 * 60 * 24));
  const hours = Math.floor(
    (diff % (1000 * 60 * 60 * 24)) /
      (1000 * 60 * 60)
  );

  if (days > 0) {
    return t('groups.invites.expiresInDays', {
      days,
      hours
    });
  }
  return t('groups.invites.expiresInHours', { hours });
}

// 拉取或追加下一页邀请列表，利用 Map 按 invite.id 去重合并分页结果并校验 auth.revision
async function refreshInvites(append = false): Promise<void> {
  if (expired.value || auth.isIdentityChanging || isRefreshing.value ||
      (append && !hasNext.value)) return;
  const request = new AbortController();
  readRequest = request;
  const revision = auth.revision;
  const current = () => readRequest === request && revision === auth.revision;
  const next = append ? page + 1 : 1;
  isRefreshing.value = true;
  failed.value = false;
  if (!append) {
    invites.value = [];
    hasNext.value = false;
    total.value = 0;
    page = 0;
  }
  try {
    const result = await app.runWithContext(() => listMyGroupInvites(next, request.signal, inviteId));
    if (!current()) return;
    const entries = new Map(invites.value.map(invite => [invite.id, invite]));
    for (const invite of result.items) entries.set(invite.id, invite);
    invites.value = [...entries.values()];
    hasNext.value = result.hasNext;
    total.value = result.total;
    page = next;
  } catch {
    if (current()) failed.value = true;
  } finally {
    if (current()) isRefreshing.value = false;
  }
}

// 提交接受或拒绝邀请：先校验正安全整数 ID 与返回回执一致性，并在 finally 中重刷列表保证状态同步
async function handleResponse(invite: GroupInviteView, accept: boolean): Promise<void> {
  if (expired.value || auth.isIdentityChanging || responding.value || isRefreshing.value) return;
  if (!Number.isSafeInteger(invite.id) || invite.id <= 0 ||
      !Number.isSafeInteger(invite.group.id) || invite.group.id <= 0) return;
  const request = new AbortController();
  writeRequest = request;
  const revision = auth.revision;
  const current = () => writeRequest === request && revision === auth.revision;
  responding.value = true;
  try {
    const receipt = await app.runWithContext(() => respondGroupInvite(invite.id, accept, request.signal));
    if (!current()) return;
    // 严格核对回执中的 inviteId、groupId 与动作方向，避免服务端/代理异常造成误判
    if (!matchesGroupInviteResponse(receipt, invite.id, invite.group.id, accept)) throw Error('Invalid invite response');
    if (accept) {
      acceptedGroup.value = invite.group;
      toast.success(t('groups.feedback.inviteAccepted'));
    } else {
      toast.info(t('groups.feedback.inviteRejected'));
    }
  } catch {
    if (current()) toast.error(t('groups.feedback.inviteResponseUnknown'));
  } finally {
    if (current()) {
      await refreshInvites();
      if (current()) responding.value = false;
    }
  }
}

// 统一中止当前读写在途请求并释放控制器引用
function clearRequests() {
  readRequest?.abort();
  writeRequest?.abort();
  readRequest = writeRequest = undefined;
}

// 挂载后订阅认证状态变更：一旦切换账号即作废本页数据并提示会话已变更
onMounted(() => {
  unsubscribe = auth.subscribe(() => {
    clearRequests();
    expired.value = true;
    invites.value = [];
    acceptedGroup.value = null;
    total.value = 0;
    hasNext.value = responding.value = isRefreshing.value = failed.value = false;
  });
  expired.value = auth.isIdentityChanging;
  void refreshInvites();
});
onBeforeUnmount(() => {
  unsubscribe?.();
  clearRequests();
});
</script>

<template>
  <div class="grid gap-4">
    <!-- 顶部状态条：待处理数量统计、单条定位回退全部入口与刷新按钮 -->
    <div
      class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <span
        class="inline-flex items-center gap-1.5 rounded-full bg-card px-3 py-1 text-xs font-medium text-muted-foreground shadow-[0_1px_3px_rgba(15,23,42,0.03)] dark:shadow-none"
      >
        <Inbox class="h-3 w-3" />
        {{ t('groups.invites.pendingCount', { count: total }) }}
      </span>
      <Button v-if="inviteId !== undefined" as-child variant="ghost" size="sm" class="rounded-full">
        <NuxtLink :to="localePath('/groups/invites')">{{ t('groups.invites.viewAll') }}</NuxtLink>
      </Button>
      <Button
        variant="ghost"
        class="h-9 w-full rounded-full bg-card px-4 shadow-[0_1px_3px_rgba(15,23,42,0.03)] hover:bg-secondary dark:shadow-none sm:w-auto"
        :disabled="isRefreshing || responding || expired"
        @click="refreshInvites()"
      >
        <RefreshCw
          :class="[
            'h-3.5 w-3.5',
            { 'animate-spin': isRefreshing }
          ]"
        />
        {{ t('common.refresh') }}
      </Button>
    </div>

    <!-- 刚接受邀请的群组直达提示条 -->
    <div v-if="acceptedGroup" class="flex flex-wrap items-center justify-between gap-2 rounded-[20px] bg-card px-4 py-3 shadow-[0_1px_3px_rgba(15,23,42,0.03)] dark:shadow-none">
      <span class="break-words text-sm font-medium" role="status">{{ acceptedGroup.name }}</span>
      <Button as-child variant="secondary" size="sm" class="rounded-full">
        <NuxtLink :to="localePath({ path: '/groups/posts', query: { group: String(acceptedGroup.id) } })">
          {{ t('groups.invites.openGroup') }}
        </NuxtLink>
      </Button>
    </div>
    <p v-if="expired" role="status">{{ t('visibility.sessionChanged') }}</p>
    <p v-else-if="failed" role="alert">{{ t('groups.feedback.loadInvitesFailed') }}</p>
    <AppEmptyState
      v-else-if="!isRefreshing && invites.length === 0 && (inviteId === undefined || !acceptedGroup)"
      :title="t(inviteId === undefined ? 'groups.invites.emptyTitle' : 'groups.invites.unavailable')"
      :description="inviteId === undefined ? t('groups.invites.emptyDescription') : undefined"
      class="max-w-none py-16"
    />

    <!-- 待处理群组邀请卡片列表 -->
    <div v-if="invites.length" class="grid gap-2.5">
      <article
        v-for="invite in invites"
        :key="invite.id"
        class="grid gap-4 rounded-[20px] bg-card p-5 shadow-[0_1px_3px_rgba(15,23,42,0.03)] transition-all hover:shadow-[0_2px_10px_rgba(15,23,42,0.05)] dark:shadow-none"
      >
        <div class="flex items-start gap-3 sm:gap-4">
          <Avatar class="h-12 w-12 shrink-0 rounded-[14px] bg-secondary sm:h-14 sm:w-14">
            <AvatarImage
              :src="invite.group.avatar"
              :alt="invite.group.name"
              class="rounded-[14px] object-cover"
            />
            <AvatarFallback
              class="rounded-[14px] bg-secondary text-base font-semibold text-muted-foreground"
            >
              {{ invite.group.name.charAt(0) }}
            </AvatarFallback>
          </Avatar>

          <div class="min-w-0 flex-1 grid gap-2">
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <h3 class="min-w-0 truncate text-[15px] font-semibold tracking-tight">
                {{ invite.group.name }}
              </h3>
              <span
                class="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
              >
                <Users class="h-3 w-3" />
                <span class="tabular-nums">{{ invite.group.memberCount }}</span>
              </span>
            </div>
            <p class="line-clamp-2 text-sm leading-relaxed text-muted-foreground">
              {{ invite.group.description }}
            </p>

            <div class="flex items-center gap-2 text-xs">
              <Avatar class="h-6 w-6 bg-secondary">
                <AvatarImage :src="invite.inviter.avatar" />
                <AvatarFallback
                  class="bg-secondary text-[10px] font-semibold text-muted-foreground"
                >
                  {{ invite.inviter.nickname.charAt(0) }}
                </AvatarFallback>
              </Avatar>
              <span class="text-foreground">
                <span class="font-medium">{{ invite.inviter.nickname }}</span>
                <span class="text-muted-foreground">
                  {{ t('groups.invites.invitedYou') }}
                </span>
              </span>
            </div>

            <blockquote
              v-if="invite.message"
              class="rounded-xl bg-secondary/70 px-3 py-2 text-sm leading-relaxed text-muted-foreground"
            >
              {{ invite.message }}
            </blockquote>
          </div>
        </div>

        <div
          class="flex flex-col gap-3 pt-1 sm:flex-row sm:items-center sm:justify-between"
        >
          <div
            class="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-[var(--ink-tertiary)]"
          >
            <span class="inline-flex items-center gap-1">
              <Clock class="h-3 w-3" />
              {{ formatTime(invite.createdAt) }}
            </span>
            <span
              v-if="invite.expiresAt"
              class="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 font-medium text-muted-foreground"
            >
              <Clock class="h-3 w-3" />
              {{ getRemainingTime(invite.expiresAt) }}
            </span>
          </div>

          <div
            class="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:items-center"
          >
            <Button
              variant="secondary"
              class="h-8 rounded-full px-4 font-medium"
              :disabled="responding || isRefreshing"
              @click="handleResponse(invite, false)"
            >
              <XCircle class="h-3.5 w-3.5" />
              {{ t('groups.invites.reject') }}
            </Button>
            <Button
              class="h-8 rounded-full px-4 font-semibold"
              :disabled="responding || isRefreshing"
              @click="handleResponse(invite, true)"
            >
              <CheckCircle class="h-3.5 w-3.5" />
              {{ t('groups.invites.accept') }}
            </Button>
          </div>
        </div>
      </article>
    </div>
    <Button v-if="hasNext" variant="ghost" class="justify-self-center rounded-full bg-card px-5"
      :disabled="responding || isRefreshing" @click="refreshInvites(true)">
      {{ t(failed ? 'common.retry' : 'common.loadMore') }}
    </Button>
  </div>
</template>
