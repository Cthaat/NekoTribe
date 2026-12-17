<!--
  账户可见性（拉黑 / 静音）管理面板：支持在“已拉黑（blocks）”与“已静音（mutes）”列表之间切换，
  分页展示被屏蔽用户及其静音过期时间，并支持解除拉黑/静音与尾页删空后的自动页码回退；
  通过 authQueueFor 的 owner revision 防止会话切换后的异步响应写回旧面板。
-->
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useNuxtApp } from '#app';
import { Button } from '@/components/ui/button';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { authQueueFor } from '@/services/auth-request-queue';
import { listUserVisibility, setUserVisibility, type VisibilityKind, type VisibilityUser } from '@/api/v2/user-visibility';

const { t, locale } = useAppLocale();
const localePath = useLocalePath();
const queue = authQueueFor(useNuxtApp());
// 绑定挂载时的认证代际，配合 disposed 标志拦截失效会话的异步回调
const owner = queue.revision;
const kind = ref<VisibilityKind>('blocks');
const users = ref<VisibilityUser[]>([]);
const page = ref(1);
const pageSize = 20;
const total = ref(0);
const loading = ref(false);
// 记录当前正在解除屏蔽的目标用户 ID，避免并发重复提交或切换页签
const removing = ref<number | null>(null);
const error = ref(false);
const removalError = ref(false);
const lastPage = computed(() => Math.max(1, Math.ceil(total.value / pageSize)));
let disposed = false;

/** 校验组件仍存活且当前认证身份未发生变更 */
const isCurrent = () => !disposed && !queue.isIdentityChanging && queue.revision === owner;
onUnmounted(() => { disposed = true; });

/**
 * 加载指定页码的拉黑或静音用户列表。
 * 若因解除操作导致总页数缩减、请求页越界，则自动回退到新的最大有效页再拉取一次。
 */
async function load(next: number): Promise<void> {
  if (loading.value || !isCurrent()) return;
  loading.value = true;
  error.value = false;
  try {
    let result = await listUserVisibility(kind.value, next, pageSize);
    if (!isCurrent()) return;
    // 当前页超出最新总页数时回退至末页重查，防止删光尾页后出现空白页
    const max = Math.max(1, Math.ceil((result.meta?.total ?? 0) / pageSize));
    if (next > max) {
      next = max;
      result = await listUserVisibility(kind.value, next, pageSize);
      if (!isCurrent()) return;
    }
    users.value = result.items;
    total.value = result.meta?.total ?? result.items.length;
    page.value = next;
  } catch {
    if (isCurrent()) error.value = true;
  } finally {
    if (isCurrent()) loading.value = false;
  }
}

/** 切换列表类别（拉黑/静音）并清空分页状态后从第 1 页重新加载 */
function selectKind(next: VisibilityKind): void {
  if (!isCurrent() || loading.value || removing.value !== null || next === kind.value) return;
  kind.value = next;
  users.value = [];
  total.value = 0;
  page.value = 1;
  removalError.value = false;
  void load(1);
}

/** 解除对目标用户的拉黑或静音，成功后按当前页码刷新（若页码越界由 load 自动回退） */
async function remove(target: number): Promise<void> {
  if (!isCurrent() || loading.value || removing.value !== null) return;
  removing.value = target;
  removalError.value = false;
  try {
    await setUserVisibility(kind.value, target, true);
    if (!isCurrent()) return;
    await load(page.value);
  } catch {
    if (isCurrent()) removalError.value = true;
  } finally {
    if (isCurrent()) removing.value = null;
  }
}

/** 格式化静音到期时间；无到期时间表示永久静音 */
function muteDuration(expiry?: string | null): string {
  if (!expiry) return t('visibility.permanent');
  return t('visibility.until', { date: new Intl.DateTimeFormat(locale.value, {
    dateStyle: 'medium', timeStyle: 'short'
  }).format(new Date(expiry)) });
}

onMounted(() => { void load(1); });
</script>

<template>
  <section class="grid gap-4 rounded-xl border border-border/60 bg-card p-4 sm:p-6">
    <h2 class="text-lg font-semibold">{{ t('visibility.title') }}</h2>
    <!-- 类别切换按钮组：已拉黑 / 已静音 -->
    <div class="flex flex-wrap gap-2" role="group" :aria-label="t('visibility.title')">
      <Button
        v-for="tab in (['blocks', 'mutes'] as const)"
        :key="tab"
        :variant="kind === tab ? 'secondary' : 'ghost'"
        :aria-pressed="kind === tab"
        :disabled="loading || removing !== null"
        size="sm"
        @click="selectKind(tab)"
      >{{ t(`visibility.${tab}`) }}</Button>
    </div>
    <p v-if="removalError" role="alert" class="text-sm text-destructive">{{ t('common.operationFailed') }}</p>
    <!-- 列表主体：依次处理加载态、错误重试、空提示与用户条目 -->
    <p v-if="loading" role="status" class="text-sm text-muted-foreground">{{ t('visibility.loading') }}</p>
    <div v-else-if="error" role="alert" class="flex flex-wrap items-center gap-2 text-sm">
      <span>{{ t('visibility.loadFailed') }}</span>
      <Button variant="outline" size="sm" @click="load(page)">{{ t('visibility.retry') }}</Button>
    </div>
    <p v-else-if="!users.length" class="text-sm text-muted-foreground">
      {{ t(kind === 'blocks' ? 'visibility.emptyBlocks' : 'visibility.emptyMutes') }}
    </p>
    <ul v-else class="divide-y divide-border">
      <li v-for="person in users" :key="person.user_id" class="flex flex-wrap items-center justify-between gap-2 py-3">
        <NuxtLink :to="localePath(`/user/${person.user_id}/profile`)" class="flex min-w-0 items-center gap-3 hover:underline">
          <Avatar class="h-9 w-9 shrink-0">
            <AvatarImage :src="person.avatar_url" alt="" />
            <AvatarFallback>{{ person.username.slice(0, 1) }}</AvatarFallback>
          </Avatar>
          <span class="grid min-w-0">
            <span class="truncate text-sm font-medium">{{ person.display_name || person.username }}</span>
            <span v-if="kind === 'mutes'" class="text-xs text-muted-foreground">{{ muteDuration(person.expires_at) }}</span>
          </span>
        </NuxtLink>
        <Button variant="outline" size="sm" :disabled="removing !== null"
          @click="remove(person.user_id)">
          {{ t(kind === 'blocks' ? 'visibility.unblock' : 'visibility.unmute') }}
        </Button>
      </li>
    </ul>
    <!-- 多页分页控制 -->
    <div v-if="lastPage > 1" class="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" :disabled="page <= 1 || loading || removing !== null" @click="load(page - 1)">{{ t('visibility.previous') }}</Button>
      <span class="text-sm tabular-nums">{{ page }} / {{ lastPage }}</span>
      <Button size="sm" variant="outline" :disabled="page >= lastPage || loading || removing !== null" @click="load(page + 1)">{{ t('visibility.next') }}</Button>
    </div>
  </section>
</template>
