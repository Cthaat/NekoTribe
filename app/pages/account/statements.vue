<!--
  账户合规声明与申诉管理页面（/account/statements）。
  支持按类型与状态筛选、分页查看平台下发的通知/警告/违约/封禁声明，执行状态标记流转，
  以及针对具体声明提交不超过 2000 字节的申诉说明；订阅鉴权队列并在切号后锁定视图，需手动重开绑定新身份。
-->
<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed } from 'vue';
import { useNuxtApp } from '#app';
import { authQueueFor } from '@/services/auth-request-queue';
import {
  AlertTriangle,
  FileWarning,
  Filter,
  Inbox,
  Loader2,
  MessageSquareWarning,
  RefreshCw
} from 'lucide-vue-next';
import {
  v2CreateStatementAppeal,
  v2ListAccountStatements,
  v2PatchAccountStatement,
  type AccountStatementVM
} from '@/services';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { toast } from 'vue-sonner';

/** 账户声明严重等级类型 */
type StatementType =
  | 'info'
  | 'warning'
  | 'strike'
  | 'suspension';
/** 账户声明处理流转状态 */
type StatementStatus =
  | 'unread'
  | 'read'
  | 'resolved'
  | 'dismissed'
  | 'appealed';

const { t } = useAppLocale();
const queue = authQueueFor(useNuxtApp());
// 绑定当前视图归属的鉴权版本号快照，用于检测跨账号切换
let owner = queue.revision;
// 递增加载序号，用于丢弃并发筛选/翻页下的乱序响应
let displayedRequest = 0;
let disposed = false;
// 身份切换或初始化即处于切号中时置为 true，阻断旧身份数据展示并要求用户重新打开
const expired = ref(queue.isIdentityChanging);
const changing = ref(queue.isIdentityChanging);

const loading = ref(false);
const page = ref(1);
const pageSize = ref(10);
const total = ref(0);
const statusFilter = ref<'all' | StatementStatus>('all');
const typeFilter = ref<'all' | StatementType>('all');
const items = ref<AccountStatementVM[]>([]);

const PILL_BASE =
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium';

// 声明类型到 i18n 文案键的映射表
const statementTypeLabelKeys: Record<StatementType, string> = {
  info: 'account.statements.types.info',
  warning: 'account.statements.types.warning',
  strike: 'account.statements.types.strike',
  suspension: 'account.statements.types.suspension'
};

/** 获取已知声明类型的本地化展示名称 */
function getStatementTypeLabel(type: StatementType): string {
  return t(statementTypeLabelKeys[type]);
}

/** 运行时类型守卫：判断后端返回的声明类型字符串是否属于受支持枚举 */
function isStatementType(type: string): type is StatementType {
  return type in statementTypeLabelKeys;
}

/** 渲染声明类型标签；未知扩展类型原样透传避免界面空白 */
function getStatementLabel(type: string): string {
  return isStatementType(type)
    ? getStatementTypeLabel(type)
    : type;
}

/** 按声明严重程度返回对应的胶囊标签配色类名 */
function typePillClass(type: string): string {
  switch (type) {
    case 'info':
      return `${PILL_BASE} border-sky-200/60 bg-sky-100/60 text-sky-700 dark:border-sky-900/40 dark:bg-sky-950/40 dark:text-sky-300`;
    case 'warning':
      return `${PILL_BASE} border-amber-200/60 bg-amber-100/60 text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300`;
    case 'strike':
      return `${PILL_BASE} border-rose-200/60 bg-rose-100/60 text-rose-700 dark:border-rose-900/40 dark:bg-rose-950/40 dark:text-rose-300`;
    case 'suspension':
      return `${PILL_BASE} border-red-200/60 bg-red-100/60 text-red-700 dark:border-red-900/40 dark:bg-red-950/40 dark:text-red-300`;
    default:
      return `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
  }
}

/** 按声明处理状态返回对应的胶囊标签配色类名 */
function statusPillClass(status: string): string {
  switch (status) {
    case 'unread':
      return `${PILL_BASE} border-primary/30 bg-primary/10 text-primary`;
    case 'read':
      return `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
    case 'resolved':
      return `${PILL_BASE} border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300`;
    case 'dismissed':
      return `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
    case 'appealed':
      return `${PILL_BASE} border-violet-200/60 bg-violet-100/60 text-violet-700 dark:border-violet-900/40 dark:bg-violet-950/40 dark:text-violet-300`;
    default:
      return `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
  }
}

// 计算分页总页数，数据为空时保底返回 1 页以稳定分页文案
const totalPages = computed(() =>
  Math.max(1, Math.ceil(total.value / pageSize.value))
);

/** 按当前页码与类型/状态筛选拉取账户声明列表；受会话有效性与最新请求序号双重守卫 */
async function load(): Promise<void> {
  if (!isCurrent()) return;
  const request = ++displayedRequest;
  const current = () => isCurrent() && request === displayedRequest;
  loading.value = true;
  try {
    const result = await v2ListAccountStatements({
      page: page.value,
      pageSize: pageSize.value,
      status:
        statusFilter.value === 'all'
          ? undefined
          : statusFilter.value,
      type:
        typeFilter.value === 'all'
          ? undefined
          : typeFilter.value
    });
    if (!current()) return;
    items.value = result.items;
    total.value = result.total;
  } catch {
    if (current()) toast.error(t('common.networkError'));
  } finally {
    if (current()) loading.value = false;
  }
}

/** 对指定声明执行状态流转操作（标记已读/未读、解决或忽略），成功后重拉列表对齐最新状态 */
async function actMark(
  id: string,
  action:
    | 'mark_read'
    | 'mark_unread'
    | 'resolve'
    | 'dismiss'
): Promise<void> {
  if (!isCurrent() || loading.value || submitting.value) return;
  const revision = owner;
  submitting.value = true;
  try {
    await v2PatchAccountStatement(Number(id), {
      action
    });
    if (!isCurrent() || owner !== revision) return;
    toast.success(t('account.statements.actionSuccess'));
    await load();
  } catch {
    if (isCurrent() && owner === revision) toast.error(t('account.statements.actionFailed'));
  } finally {
    if (isCurrent() && owner === revision) submitting.value = false;
  }
}

// 当前正在发起申诉的声明 ID（非空时打开申诉对话框）及申诉草稿文本
const showAppeal = ref<null | string>(null);
const appealMsg = ref('');
const submitting = ref(false);

// 将 Dialog 的布尔开关态映射到 showAppeal，关闭时统一清理申诉草稿
const appealDialogOpen = computed({
  get: () => showAppeal.value !== null,
  set: (open: boolean) => {
    if (!open) {
      closeAppealDialog();
    }
  }
});

/** 筛选条件变更或重开会话时重置回第 1 页并拉取数据 */
function reloadFromFirstPage(): void {
  page.value = 1;
  load();
}

/** 关闭申诉对话框并清空已输入申诉内容 */
function closeAppealDialog(): void {
  showAppeal.value = null;
  appealMsg.value = '';
}

/**
 * 提交指定声明的申诉说明：
 * 前置校验内容非空且 UTF-8 字节数不超过 2000（与后端存储上限对齐）；
 * HTTP 409 冲突时专门提示已存在待审申诉。
 */
async function submitAppeal(id: string): Promise<void> {
  if (!isCurrent() || submitting.value) return;
  const revision = owner;
  const message = appealMsg.value.trim();
  if (!message) return;
  if (new TextEncoder().encode(message).length > 2000) {
    toast.error(t('account.statements.appealTooLong'));
    return;
  }
  submitting.value = true;
  try {
    await v2CreateStatementAppeal(Number(id), {
      appealMessage: message
    });
    if (!isCurrent() || owner !== revision) return;
    toast.success(t('account.statements.appealSubmitted'));
    closeAppealDialog();
    await load();
  } catch (error) {
    if (isCurrent() && owner === revision) {
      // 409 表示该声明已有处于处理中的申诉单，避免重复提交
      const pending = typeof error === 'object' && error !== null &&
        'statusCode' in error && error.statusCode === 409;
      toast.error(t(pending ? 'account.statements.appealPending' : 'account.statements.appealFailed'));
    }
  } finally {
    if (isCurrent() && owner === revision) submitting.value = false;
  }
}

/** 提交当前申诉弹窗所绑定声明的申诉表单 */
async function submitCurrentAppeal(): Promise<void> {
  if (!showAppeal.value) return;
  await submitAppeal(showAppeal.value);
}

/** 校验当前页面上下文仍归属原始会话版本且未被释放或过期 */
function isCurrent(): boolean {
  return !disposed && !expired.value && !queue.isIdentityChanging && queue.revision === owner;
}

/** 在新身份就绪后由用户主动重开页面：重新绑定 owner 版本并加载首页声明 */
function reopen(): void {
  if (queue.isIdentityChanging) return;
  owner = queue.revision;
  expired.value = false;
  reloadFromFirstPage();
}

// 订阅鉴权队列：只要正在切号或鉴权版本脱离 owner，立即清空列表、关闭弹窗并进入会话变更锁定态
const stop = queue.subscribe(() => {
  changing.value = queue.isIdentityChanging;
  if (!changing.value && queue.revision === owner) return;
  displayedRequest++;
  items.value = [];
  total.value = 0;
  loading.value = false;
  submitting.value = false;
  expired.value = true;
  closeAppealDialog();
});
onMounted(load);
onUnmounted(() => { disposed = true; stop(); });
</script>

<template>
  <div v-if="expired" role="status" class="grid gap-3 rounded-xl border border-border/60 bg-card p-5">
    <p>{{ t('account.settings.sessionChanged') }}</p>
    <Button :disabled="changing" class="w-fit" @click="reopen">{{ t('account.settings.reopen') }}</Button>
  </div>
  <div v-else class="grid gap-4">
    <section
      class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header class="flex items-start gap-3">
        <span
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400"
        >
          <FileWarning class="h-4 w-4" />
        </span>
        <div class="min-w-0 grid gap-0.5">
          <h2 class="text-lg font-semibold tracking-tight">
            {{ t('account.statements.title') }}
          </h2>
          <p class="text-xs text-muted-foreground">
            {{ t('account.statements.description') }}
          </p>
        </div>
      </header>
    </section>

    <!-- 声明筛选栏：按声明类型与处理状态过滤，并提供手动刷新 -->
    <section
      class="grid gap-3 rounded-xl border border-border/60 bg-card p-4 shadow-none sm:flex sm:flex-wrap sm:items-center"
    >
      <div class="flex items-center gap-2 text-xs font-medium text-muted-foreground sm:mr-2">
        <Filter class="h-3.5 w-3.5" />
        <span class="uppercase tracking-wider">
          {{ t('moderation.filters.title') }}
        </span>
      </div>
      <Select
        v-model="typeFilter"
        @update:model-value="reloadFromFirstPage"
      >
        <SelectTrigger class="h-9 w-full rounded-md shadow-xs sm:w-[160px]">
          <SelectValue :placeholder="t('account.statements.filters.type')" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">
            {{ t('account.statements.types.all') }}
          </SelectItem>
          <SelectItem value="info">
            {{ t('account.statements.types.info') }}
          </SelectItem>
          <SelectItem value="warning">
            {{ t('account.statements.types.warning') }}
          </SelectItem>
          <SelectItem value="strike">
            {{ t('account.statements.types.strike') }}
          </SelectItem>
          <SelectItem value="suspension">
            {{ t('account.statements.types.suspension') }}
          </SelectItem>
        </SelectContent>
      </Select>
      <Select
        v-model="statusFilter"
        @update:model-value="reloadFromFirstPage"
      >
        <SelectTrigger class="h-9 w-full rounded-md shadow-xs sm:w-[160px]">
          <SelectValue :placeholder="t('account.statements.filters.status')" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">
            {{ t('account.statements.status.all') }}
          </SelectItem>
          <SelectItem value="unread">
            {{ t('account.statements.status.unread') }}
          </SelectItem>
          <SelectItem value="read">
            {{ t('account.statements.status.read') }}
          </SelectItem>
          <SelectItem value="appealed">
            {{ t('account.statements.status.appealed') }}
          </SelectItem>
          <SelectItem value="resolved">
            {{ t('account.statements.status.resolved') }}
          </SelectItem>
          <SelectItem value="dismissed">
            {{ t('account.statements.status.dismissed') }}
          </SelectItem>
        </SelectContent>
      </Select>
      <Button
        variant="outline"
        class="h-9 w-full rounded-md shadow-xs sm:ml-auto sm:w-auto"
        :disabled="loading"
        @click="load()"
      >
        <Loader2 v-if="loading" class="h-3.5 w-3.5 animate-spin" />
        <RefreshCw v-else class="h-3.5 w-3.5" />
        {{ t('common.refresh') }}
      </Button>
    </section>

    <!-- 声明内容区：依次处理首次加载骨架屏、空状态及声明卡片列表（含状态流转与申诉按钮） -->
    <div
      v-if="loading && items.length === 0"
      class="grid gap-3"
    >
      <div
        v-for="item in 3"
        :key="item"
        class="rounded-xl border border-border/60 bg-card p-5 shadow-none"
      >
        <Skeleton class="h-24 rounded-lg" />
      </div>
    </div>

    <div
      v-else-if="items.length === 0"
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

    <template v-else>
      <article
        v-for="it in items"
        :key="it.id"
        class="grid gap-3 rounded-xl border border-border/60 bg-card p-5 shadow-none transition-all hover:border-border hover:shadow-md"
      >
        <header class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div class="flex min-w-0 items-start gap-3">
            <span
              :class="[
                'flex h-9 w-9 shrink-0 items-center justify-center rounded-md',
                it.type === 'strike' || it.type === 'suspension'
                  ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
                  : it.type === 'warning'
                    ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
                    : 'bg-sky-500/10 text-sky-600 dark:text-sky-400'
              ]"
            >
              <AlertTriangle class="h-4 w-4" />
            </span>
            <div class="min-w-0 grid gap-0.5">
              <h3 class="text-base font-semibold tracking-tight">
                {{ it.title }}
              </h3>
              <p class="text-[11px] text-muted-foreground">
                <span class="font-mono tabular-nums">
                  {{ new Date(it.createdAt).toLocaleString() }}
                </span>
                <span v-if="it.policy" class="mx-1">·</span>
                <span v-if="it.policy">{{ it.policy }}</span>
              </p>
            </div>
          </div>
          <div class="flex flex-wrap gap-2 sm:justify-end">
            <span :class="typePillClass(it.type)">
              {{ getStatementLabel(it.type) }}
            </span>
            <span :class="statusPillClass(it.status)">
              {{ t(`account.statements.status.${it.status}`) }}
            </span>
          </div>
        </header>

        <p class="text-sm leading-relaxed text-muted-foreground">
          {{ it.message }}
        </p>

        <div
          v-if="it.appeal"
          class="flex items-center gap-2 rounded-lg border border-amber-200/60 bg-amber-50/60 px-3 py-2 text-xs text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300"
        >
          <MessageSquareWarning class="h-3.5 w-3.5 shrink-0" />
          <span>
            {{ t('account.statements.appealStatus') }}:
            <span class="font-medium">{{ it.appeal.status }}</span>
          </span>
        </div>

        <div class="flex flex-wrap gap-2 border-t border-border/60 pt-3">
          <Button
            size="sm"
            variant="ghost"
            class="h-8 rounded-md"
            :disabled="loading || submitting"
            @click="
              actMark(
                it.id,
                it.status === 'unread'
                  ? 'mark_read'
                  : 'mark_unread'
              )
            "
          >
            {{
              it.status === 'unread'
                ? t('account.statements.actions.markRead')
                : t('account.statements.actions.markUnread')
            }}
          </Button>
          <Button
            size="sm"
            variant="outline"
            class="h-8 rounded-md shadow-xs"
            :disabled="loading || submitting"
            @click="actMark(it.id, 'resolve')"
          >
            {{ t('account.statements.actions.resolve') }}
          </Button>
          <Button
            size="sm"
            variant="outline"
            class="h-8 rounded-md shadow-xs"
            :disabled="loading || submitting"
            @click="actMark(it.id, 'dismiss')"
          >
            {{ t('account.statements.actions.dismiss') }}
          </Button>
          <Button
            size="sm"
            class="h-8 rounded-md shadow-xs"
            :disabled="loading || submitting"
            @click="showAppeal = it.id"
          >
            {{ t('account.statements.actions.appeal') }}
          </Button>
        </div>
      </article>
    </template>

    <!-- 声明列表服务端分页条 -->
    <div
      v-if="items.length > 0"
      class="flex flex-col gap-3 rounded-xl border border-border/60 bg-card p-4 shadow-none sm:flex-row sm:items-center sm:justify-between"
    >
      <div class="text-xs text-muted-foreground">
        {{
          t('common.pagination', {
            page,
            totalPages,
            total
          })
        }}
      </div>
      <div class="grid grid-cols-2 gap-2 sm:flex sm:items-center">
        <Button
          size="sm"
          variant="outline"
          class="h-8 rounded-md shadow-xs"
          :disabled="loading || page <= 1"
          @click="
            page = Math.max(1, page - 1);
            load();
          "
        >
          {{ t('common.prev') }}
        </Button>
        <Button
          size="sm"
          variant="outline"
          class="h-8 rounded-md shadow-xs"
          :disabled="loading || page >= totalPages"
          @click="
            page = Math.min(totalPages, page + 1);
            load();
          "
        >
          {{ t('common.next') }}
        </Button>
      </div>
    </div>

    <!-- 提交声明申诉说明弹窗 -->
    <Dialog
      v-if="showAppeal !== null"
      v-model:open="appealDialogOpen"
    >
      <DialogContent
        class="flex max-h-[88vh] max-w-lg flex-col overflow-hidden rounded-xl border-border/60 p-0"
      >
        <DialogHeader
          class="border-b border-border/60 bg-background/60 px-5 py-4 backdrop-blur"
        >
          <DialogTitle class="flex items-center gap-2 text-base font-semibold tracking-tight">
            <span
              class="flex h-7 w-7 items-center justify-center rounded-md bg-violet-500/10 text-violet-600 dark:text-violet-400"
            >
              <MessageSquareWarning class="h-3.5 w-3.5" />
            </span>
            {{ t('account.statements.appealTitle') }}
          </DialogTitle>
          <DialogDescription class="text-xs">
            {{ t('account.statements.appealPlaceholder') }}
          </DialogDescription>
        </DialogHeader>

        <div class="grid gap-2 px-5 py-4">
          <label class="text-xs font-medium">
            {{ t('account.statements.appealTitle') }}
          </label>
          <Textarea
            v-model="appealMsg"
            rows="5"
            class="resize-none shadow-xs"
            :placeholder="t('account.statements.appealPlaceholder')"
          />
        </div>

        <DialogFooter
          class="flex-col gap-2 border-t border-border/60 bg-muted/20 px-5 py-3 sm:flex-row"
        >
          <Button
            variant="ghost"
            class="h-9 w-full rounded-md sm:w-auto"
            @click="closeAppealDialog"
          >
            {{ t('common.cancel') }}
          </Button>
          <Button
            class="h-9 w-full rounded-md shadow-xs sm:w-auto"
            :disabled="submitting || !appealMsg.trim()"
            @click="submitCurrentAppeal"
          >
            <Loader2 v-if="submitting" class="h-3.5 w-3.5 animate-spin" />
            {{ submitting ? t('common.processing') : t('common.submit') }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
