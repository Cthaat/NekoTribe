<!--
  活跃登录会话管理页面（/account/active）。
  分页展示当前账号在各设备上的登录会话，支持吊销单个非当前会话及二次确认后批量吊销其他所有设备。
  通过 auth.revision 与递增请求编号隔离身份切换与并发分页竞态。
-->
<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue';
import {
  Inbox,
  Loader2,
  Monitor,
  RefreshCw,
  ShieldOff,
  Smartphone
} from 'lucide-vue-next';
import {
  v2ListSessions,
  v2RevokeOtherSessions,
  v2RevokeSession,
  type SessionVM
} from '@/services';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { toast } from 'vue-sonner';
import { authQueueFor } from '@/services/auth-request-queue';

const { t } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);
let unsubscribe: (() => void) | undefined;
let mounted = false;
// 递增加载序号，用于丢弃较晚返回的过期分页响应
let request = 0;
// 守卫条件：组件仍在挂载且当前鉴权版本未发生变化、不处于切号中
const current = (revision: number) => mounted && revision === auth.revision && !auth.isIdentityChanging;

const PILL_BASE =
  'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium';

const loading = ref(false);
const sessions = ref<SessionVM[]>([]);
const page = ref(1);
const hasNext = ref(false);
const total = ref(0);
const changing = ref(false);
// 非空时打开“吊销其他设备”确认弹窗，并绑定弹窗开启时的鉴权版本以防跨账号误提交
const confirmRevision = ref<number | null>(null);

/** 分页拉取活跃会话列表；若当前非首页已无数据（如末页条目全部被吊销）则自动回退到第 1 页 */
async function load(target = 1): Promise<void> {
  const revision = auth.revision;
  if (!current(revision)) return;
  const id = ++request;
  const valid = () => current(revision) && id === request;
  loading.value = true;
  try {
    let result = await app.runWithContext(() => v2ListSessions(target));
    if (!valid()) return;
    // 防止停留在空页：非首页面返回空列表时回退加载首页
    if (target > 1 && !result.items.length) {
      result = await app.runWithContext(() => v2ListSessions(1));
      if (!valid()) return;
    }
    sessions.value = result.items;
    page.value = result.page;
    total.value = result.total;
    hasNext.value = result.hasNext;
  } catch {
    if (valid()) toast.error(t('account.active.feedback.loadFailed'));
  } finally {
    if (valid()) loading.value = false;
  }
}

/** 吊销指定非当前设备会话；前置校验阻止误吊销本机会话 */
async function revoke(id: string): Promise<void> {
  if (!sessions.value.some(session => session.id === id && !session.current)) return;
  await change(() => v2RevokeSession(id), id);
}

/** 打开批量吊销确认弹窗并快照当前鉴权版本 */
function askRevokeOthers(): void {
  if (loading.value || changing.value || !current(auth.revision)) return;
  confirmRevision.value = auth.revision;
}

/** 确认批量吊销除本机外的其他全部会话，核对快照鉴权版本后执行 */
async function revokeOthers(): Promise<void> {
  const revision = confirmRevision.value;
  confirmRevision.value = null;
  if (revision !== null && current(revision)) await change(v2RevokeOtherSessions);
}

/**
 * 统一执行单个或批量会话吊销流程：
 * 持有 changing 串行锁，成功后先乐观剔除前端列表项，再重新拉取分页数据对齐总数与翻页状态。
 */
async function change(action: () => Promise<unknown>, id?: string): Promise<void> {
  const revision = auth.revision;
  if (loading.value || changing.value || !current(revision)) return;
  changing.value = true;
  try {
    await app.runWithContext(action);
    if (!current(revision)) return;
    // 单个吊销仅移除目标会话，批量吊销则仅保留当前本机会话
    sessions.value = sessions.value.filter(session => id ? session.id !== id : session.current);
    toast.success(t(id ? 'account.active.feedback.revoked' : 'account.active.feedback.othersRevoked'));
    await load(id ? page.value : 1);
  } catch {
    if (current(revision)) toast.error(t('account.active.feedback.operationFailed'));
  } finally {
    if (current(revision)) changing.value = false;
  }
}

/** 根据设备描述信息关键词判定是否渲染移动设备图标 */
function isMobileDevice(info: string): boolean {
  const lower = (info || '').toLowerCase();
  return (
    lower.includes('mobile') ||
    lower.includes('android') ||
    lower.includes('iphone') ||
    lower.includes('ipad')
  );
}

onMounted(() => {
  mounted = true;
  // 订阅鉴权身份变动：切号/登出时立刻作废在途请求、清空列表并关闭确认弹窗
  unsubscribe = auth.subscribe(() => {
    request++;
    sessions.value = [];
    loading.value = changing.value = hasNext.value = false;
    page.value = 1;
    total.value = 0;
    confirmRevision.value = null;
  });
  void load();
});
onBeforeUnmount(() => { mounted = false; unsubscribe?.(); });
</script>

<template>
  <div class="grid gap-4">
    <!-- 页头说明卡片及刷新/批量吊销操作按钮 -->
    <section
      class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header
        class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
      >
        <div class="flex items-start gap-3">
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
          >
            <Monitor class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h2 class="text-lg font-semibold tracking-tight">
              {{ t('account.active.title') }}
            </h2>
            <p class="text-xs text-muted-foreground">
              {{ t('account.active.description') }}
            </p>
          </div>
        </div>
        <div class="flex flex-col gap-2 sm:flex-row">
          <Button
            variant="outline"
            class="h-9 rounded-md shadow-xs"
            :disabled="loading || changing"
            @click="load(page)"
          >
            <Loader2 v-if="loading" class="h-3.5 w-3.5 animate-spin" />
            <RefreshCw v-else class="h-3.5 w-3.5" />
            {{ t('common.refresh') }}
          </Button>
          <Button
            variant="destructive"
            class="h-9 rounded-md shadow-xs"
            :disabled="loading || changing || (total <= 1 && !sessions.some(session => !session.current))"
            @click="askRevokeOthers()"
          >
            <ShieldOff class="h-3.5 w-3.5" />
            {{ t('account.active.revokeOthers') }}
          </Button>
        </div>
      </header>
    </section>
    <!-- 批量吊销其他全部设备的二次确认弹窗 -->
    <Dialog :open="confirmRevision !== null" @update:open="open => { if (!open) confirmRevision = null }">
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{{ t('account.active.revokeOthers') }}</DialogTitle>
          <DialogDescription>{{ t('account.active.confirmRevokeOthers') }}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" @click="confirmRevision = null">{{ t('common.cancel') }}</Button>
          <Button variant="destructive" @click="revokeOthers()">{{ t('account.active.revokeOthers') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- 会话列表区域：无数据时展示空态，否则渲染带本机高亮与单条吊销按钮的表格 -->
    <div
      v-if="!sessions.length"
      class="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/60 bg-muted/10 py-12 text-center"
    >
      <span
        class="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60"
      >
        <Inbox class="h-5 w-5 text-muted-foreground" />
      </span>
      <p class="text-sm text-muted-foreground">
        {{ t('common.empty') }}
      </p>
    </div>

    <section
      v-else
      class="mobile-scroll-safe rounded-xl border border-border/60 bg-card shadow-none"
    >
      <Table class="min-w-[760px]">
        <TableHeader>
          <TableRow class="border-border/60 bg-muted/20 hover:bg-muted/30">
            <TableHead class="h-9 whitespace-nowrap text-[11px] uppercase tracking-wider text-muted-foreground">
              {{ t('account.active.thisDevice') }}
            </TableHead>
            <TableHead class="h-9 text-[11px] uppercase tracking-wider text-muted-foreground">
              {{ t('account.active.description') }}
            </TableHead>
            <TableHead class="h-9 text-[11px] uppercase tracking-wider text-muted-foreground">
              {{ t('account.active.sessionId') }}
            </TableHead>
            <TableHead class="h-9 text-right text-[11px] uppercase tracking-wider text-muted-foreground">
              {{ t('account.active.revoke') }}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow
            v-for="s in sessions"
            :key="s.id"
            class="border-border/60 align-top"
            :class="s.current ? 'bg-primary/5' : ''"
          >
            <TableCell class="whitespace-nowrap">
              <span
                :class="
                  s.current
                    ? `${PILL_BASE} border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300`
                    : `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`
                "
              >
                {{
                  s.current
                    ? t('account.active.thisDevice')
                    : t('account.active.otherDevice')
                }}
              </span>
            </TableCell>
            <TableCell>
              <div class="flex items-start gap-3">
                <span
                  class="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted/50 text-muted-foreground"
                >
                  <Smartphone
                    v-if="isMobileDevice(s.deviceInfo)"
                    class="h-3.5 w-3.5"
                  />
                  <Monitor v-else class="h-3.5 w-3.5" />
                </span>
                <div class="grid gap-0.5">
                  <div class="text-sm font-medium">
                    {{ s.deviceInfo }}
                  </div>
                  <div class="font-mono text-[11px] text-muted-foreground">
                    {{ s.ipAddress }}
                  </div>
                  <div class="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {{ new Date(s.lastAccessedAt).toLocaleString() }}
                  </div>
                </div>
              </div>
            </TableCell>
            <TableCell
              class="max-w-[18rem] truncate font-mono text-xs text-muted-foreground"
            >
              {{ s.id }}
            </TableCell>
            <TableCell class="text-right">
              <Button
                size="sm"
                variant="outline"
                class="h-8 rounded-md shadow-xs"
                :disabled="s.current || loading || changing"
                @click="revoke(s.id)"
              >
                {{ t('account.active.revoke') }}
              </Button>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </section>
    <!-- 服务端分页导航控件 -->
    <div v-if="page > 1 || hasNext" class="flex gap-2">
      <Button v-if="page > 1" variant="outline" :disabled="loading || changing" @click="load(page - 1)">{{ t('account.active.previousPage') }}</Button>
      <Button v-if="hasNext" variant="outline" :disabled="loading || changing" @click="load(page + 1)">{{ t('account.active.nextPage') }}</Button>
    </div>
  </div>
</template>
