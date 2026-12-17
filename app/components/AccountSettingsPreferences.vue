<!--
  账户偏好设置表单组件：管理隐私可见性、在线状态、陌生人私信、站内/桌面/邮件通知及登录告警。
  采用服务端快照差量补丁（settingsPatch）提交变更，保存失败时进入 saveUncertain 状态以防覆盖未知服务端状态；
  所有异步读写均绑定挂载时的 ownerRevision，配合 AccountSessionGate 隔离跨账号数据污染。
-->
<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted } from 'vue';
import { useNuxtApp } from '#app';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import { desktopNotificationsEnabled, desktopNotificationsSupported, setDesktopNotificationsEnabled } from '@/utils/desktop-notifications';
import type { AccountSettingsVM, UpdateAccountSettingsFormVM } from '@/types/account';
import {
  Bell,
  Eye,
  Loader2,
  RefreshCw,
  Save,
  Settings as SettingsIcon,
  ShieldCheck
} from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import {
  v2GetSettings,
  v2PatchSettings
} from '@/services';
import { toast } from 'vue-sonner';

const { t } = useAppLocale();

// 加载/保存状态、服务端基准快照与错误/不确定态标记
const loading = ref(false);
const saving = ref(false);
const snapshot = ref<AccountSettingsVM | null>(null);
const statusFailed = ref(false);
// 当 PATCH 请求失败时无法确定服务端是否已落库，置为 true 并清空 snapshot，要求用户刷新后再编辑
const saveUncertain = ref(false);
const queue = authQueueFor(useNuxtApp());
const account = usePreferenceStore();
const ownerRevision = queue.revision;
let disposed = false;
/** 校验组件未卸载且仍属于挂载时的同一认证会话，防止切号后回写表单或误提交 */
function isCurrent(): boolean {
  return !disposed && !queue.isIdentityChanging && queue.revision === ownerRevision;
}
onUnmounted(() => {
  disposed = true;
  snapshot.value = null;
  if (typeof window !== 'undefined') window.removeEventListener('focus', readDesktopState);
});

// 远端账户偏好字段与本地浏览器桌面通知权限/开关状态
const loginAlerts = ref(true);
const profileVisibility = ref('');
const showOnlineStatus = ref(true);
const allowDmFromStrangers = ref(false);
const pushNotificationEnabled = ref(true);
const emailNotificationEnabled = ref(true);
const desktopEnabled = ref(false);
const desktopChanging = ref(false);
const desktopPermission = ref<NotificationPermission | 'unsupported' | null>(null);
const desktopFailed = ref(false);

/** 读取当前浏览器 Notification 权限及本账号在本地存储中的桌面通知开关（窗口聚焦时也会同步） */
function readDesktopState() {
  if (!isCurrent()) return;
  desktopPermission.value = desktopNotificationsSupported() ? window.Notification.permission : 'unsupported';
  desktopEnabled.value = desktopNotificationsEnabled(account.preferences.user.id);
}

/** 切换浏览器桌面通知：开启前按需申请 Notification 权限，授权后持久化按用户隔离的本地开关 */
async function toggleDesktopNotifications() {
  if (!isCurrent() || desktopChanging.value || !desktopNotificationsSupported()) return;
  const userId = account.preferences.user.id;
  const enable = !desktopEnabled.value;
  desktopChanging.value = true;
  desktopFailed.value = false;
  try {
    const permission = enable && window.Notification.permission === 'default'
      ? await window.Notification.requestPermission() : window.Notification.permission;
    // 权限弹窗异步等待期间若发生切号或卸载，则放弃写入
    if (!isCurrent() || account.preferences.user.id !== userId) return;
    desktopPermission.value = permission;
    if (enable && permission !== 'granted') return;
    desktopFailed.value = !setDesktopNotificationsEnabled(userId, enable);
    desktopEnabled.value = desktopNotificationsEnabled(userId);
  } catch {
    if (isCurrent()) desktopFailed.value = true;
  } finally {
    desktopChanging.value = false;
  }
}

/** 将服务端返回的设置同步到表单字段，并更新基准快照用于后续脏检查 */
function applySettings(settings: AccountSettingsVM): void {
  loginAlerts.value = settings.loginAlerts;
  profileVisibility.value = settings.profileVisibility;
  showOnlineStatus.value = settings.showOnlineStatus;
  allowDmFromStrangers.value = settings.allowDmFromStrangers;
  pushNotificationEnabled.value = settings.pushNotificationEnabled;
  emailNotificationEnabled.value = settings.emailNotificationEnabled;
  snapshot.value = { ...settings };
}

/** 计算当前表单与基准快照的差量补丁；无快照或 profileVisibility 非法时返回 null 禁止提交 */
function settingsPatch(): UpdateAccountSettingsFormVM | null {
  const previous = snapshot.value;
  if (!previous) return null;
  const patch: UpdateAccountSettingsFormVM = {};
  if (loginAlerts.value !== previous.loginAlerts) patch.loginAlerts = loginAlerts.value;
  if (showOnlineStatus.value !== previous.showOnlineStatus) patch.showOnlineStatus = showOnlineStatus.value;
  if (allowDmFromStrangers.value !== previous.allowDmFromStrangers) patch.allowDmFromStrangers = allowDmFromStrangers.value;
  if (pushNotificationEnabled.value !== previous.pushNotificationEnabled) patch.pushNotificationEnabled = pushNotificationEnabled.value;
  if (emailNotificationEnabled.value !== previous.emailNotificationEnabled) patch.emailNotificationEnabled = emailNotificationEnabled.value;
  if (profileVisibility.value !== previous.profileVisibility) {
    if (profileVisibility.value !== 'public' && profileVisibility.value !== 'private') return null;
    patch.profileVisibility = profileVisibility.value;
  }
  return patch;
}
/** 仅在空闲态且存在合法差量变更时启用保存按钮 */
const canSave = computed(() => {
  const patch = settingsPatch();
  return !loading.value && !saving.value && patch !== null && Object.keys(patch).length > 0;
});

/** 从服务端拉取账户设置快照，成功后清除可能残留的 saveUncertain 警告 */
async function loadSettings(): Promise<void> {
  if (!isCurrent() || loading.value || saving.value) return;
  loading.value = true;
  snapshot.value = null;
  statusFailed.value = false;
  try {
    const settings = await v2GetSettings();
    if (!isCurrent()) return;
    applySettings(settings);
    saveUncertain.value = false;
  } catch {
    if (!isCurrent()) return;
    statusFailed.value = true;
    toast.error(t('account.settings.feedback.loadFailed'));
  } finally {
    if (isCurrent()) loading.value = false;
  }
}

/** 仅提交差量变更字段至服务端；失败时清空快照并进入不确定态，引导用户刷新确认 */
async function saveSettings(): Promise<void> {
  if (!isCurrent() || loading.value || saving.value) return;
  const patch = settingsPatch();
  if (!patch || Object.keys(patch).length === 0) return;
  saving.value = true;
  try {
    const settings = await v2PatchSettings(patch);
    if (!isCurrent()) return;
    applySettings(settings);
    toast.success(t('account.settings.feedback.saved'));
  } catch {
    if (!isCurrent()) return;
    snapshot.value = null;
    saveUncertain.value = true;
    toast.error(t('account.settings.feedback.saveUncertain'));
  } finally {
    if (isCurrent()) saving.value = false;
  }
}

onMounted(() => {
  void loadSettings();
  readDesktopState();
  // 用户可能在浏览器设置页修改了通知权限，切回标签页时自动重新同步权限状态
  window.addEventListener('focus', readDesktopState);
});
</script>

<template>
  <div class="grid gap-4">
    <!-- 顶部操作栏：标题说明、手动刷新与差量保存按钮 -->
    <section class="grid gap-4 rounded-2xl bg-[var(--hover)]/80 p-5 sm:p-6">
      <header
        class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div class="flex items-start gap-3">
          <span
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary"
          >
            <SettingsIcon class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h2 class="text-lg font-bold tracking-tight">
              {{ t('account.settings.title') }}
            </h2>
            <p class="text-xs text-muted-foreground">
              {{ t('account.settings.description') }}
            </p>
          </div>
        </div>
        <div class="flex flex-col gap-2 sm:flex-row">
          <Button
            variant="outline"
              size="icon"
              class="size-9 border-[var(--divider)]"
              :aria-label="t('common.refresh')"
              :title="t('common.refresh')"
            :disabled="loading || saving"
            @click="loadSettings()"
          >
            <Loader2 v-if="loading" class="h-3.5 w-3.5 animate-spin" />
            <RefreshCw v-else class="h-3.5 w-3.5" />
          </Button>
          <Button
            :variant="canSave ? 'default' : 'secondary'"
            class="pressable h-9 rounded-full disabled:opacity-70"
            :disabled="!canSave"
            @click="saveSettings()"
          >
            <Loader2 v-if="saving" class="h-3.5 w-3.5 animate-spin" />
            <Save v-else class="h-3.5 w-3.5" />
            {{ t('account.settings.save') }}
          </Button>
        </div>
      </header>
    </section>

    <p v-if="loading" role="status" class="text-sm text-muted-foreground">{{ t('account.settings.feedback.loading') }}</p>
    <p v-else-if="statusFailed" role="alert" class="text-sm text-destructive">{{ t('account.settings.feedback.loadFailed') }}</p>
    <p v-else-if="saveUncertain" role="alert" class="text-sm text-destructive">{{ t('account.settings.feedback.saveUncertain') }}</p>
    <template v-if="snapshot">

    <!-- 隐私设置分区：主页可见性、在线状态与陌生人私信 -->
    <section class="grid gap-3 rounded-2xl bg-[var(--hover)]/80 p-5 sm:p-6">
      <header class="flex items-center gap-3 pb-1">
        <span
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-sky-500/12 text-sky-600 dark:text-sky-400"
        >
          <Eye class="h-4 w-4" />
        </span>
        <div class="min-w-0 grid gap-0.5">
          <h3 class="text-base font-semibold tracking-tight">
            {{ t('account.settings.privacy') }}
          </h3>
        </div>
      </header>

      <div class="divide-y divide-[var(--divider)] rounded-xl bg-background/70 px-4">
        <div
          class="flex min-h-[56px] flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between"
        >
          <div class="min-w-0">
            <div class="text-sm font-medium">
              {{ t('account.settings.visibility') }}
            </div>
            <div class="mt-0.5 text-xs text-muted-foreground">
              {{ t('account.settings.visibilityDesc') }}
            </div>
          </div>
          <Select v-model="profileVisibility" :disabled="loading || saving">
            <SelectTrigger class="h-9 w-full rounded-full sm:w-[160px]">
              <SelectValue placeholder="-" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="public">
                {{ t('account.settings.visibilityPublic') }}
              </SelectItem>
              <SelectItem value="private">
                {{ t('account.settings.visibilityPrivate') }}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div class="flex min-h-[56px] items-center justify-between gap-4 py-3.5">
          <div class="min-w-0">
            <div class="text-sm font-medium">
              {{ t('account.settings.showOnline') }}
            </div>
            <div class="mt-0.5 text-xs text-muted-foreground">
              {{ t('account.settings.showOnlineDesc') }}
            </div>
          </div>
          <Switch v-model:checked="showOnlineStatus" :disabled="loading || saving" />
        </div>

        <div class="flex min-h-[56px] items-center justify-between gap-4 py-3.5">
          <div class="min-w-0">
            <div class="text-sm font-medium">
              {{ t('account.settings.allowDM') }}
            </div>
            <div class="mt-0.5 text-xs text-muted-foreground">
              {{ t('account.settings.allowDMDesc') }}
            </div>
          </div>
          <Switch v-model:checked="allowDmFromStrangers" :disabled="loading || saving" />
        </div>
      </div>
    </section>

    <!-- 通知设置分区：推送通知、浏览器桌面通知与邮件通知 -->
    <section class="grid gap-3 rounded-2xl bg-[var(--hover)]/80 p-5 sm:p-6">
      <header class="flex items-center gap-3 pb-1">
        <span
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-violet-500/12 text-violet-600 dark:text-violet-400"
        >
          <Bell class="h-4 w-4" />
        </span>
        <div class="min-w-0 grid gap-0.5">
          <h3 class="text-base font-semibold tracking-tight">
            {{ t('account.settings.notifications') }}
          </h3>
        </div>
      </header>

      <div class="divide-y divide-[var(--divider)] rounded-xl bg-background/70 px-4">
        <div class="flex min-h-[56px] items-center justify-between gap-4 py-3.5">
          <div class="min-w-0">
            <div class="text-sm font-medium">
              {{ t('account.settings.push') }}
            </div>
            <div class="mt-0.5 text-xs text-muted-foreground">
              {{ t('account.settings.pushDesc') }}
            </div>
          </div>
          <Switch v-model:checked="pushNotificationEnabled" :disabled="loading || saving" />
        </div>
        <div class="flex min-h-[56px] items-center justify-between gap-4 py-3.5">
          <div class="min-w-0">
            <div class="text-sm font-medium">{{ t('notifications.desktop.setting') }}</div>
            <p class="mt-0.5 text-xs text-muted-foreground" role="status">
              {{ t(desktopFailed ? 'notifications.desktop.error' : desktopPermission === 'unsupported' ? 'notifications.desktop.unsupported' :
                desktopPermission === 'denied' ? 'notifications.desktop.denied' : 'notifications.desktop.description') }}
            </p>
          </div>
          <Button
            type="button" size="sm" variant="outline" class="rounded-full" :aria-pressed="desktopEnabled"
            :disabled="desktopChanging || desktopPermission === null || desktopPermission === 'unsupported' || (!desktopEnabled && desktopPermission === 'denied')"
            @click="toggleDesktopNotifications"
          >
            {{ t(desktopEnabled ? 'notifications.desktop.disable' : 'notifications.desktop.enable') }}
          </Button>
        </div>
        <div class="flex min-h-[56px] items-center justify-between gap-4 py-3.5">
          <div class="min-w-0">
            <div class="text-sm font-medium">
              {{ t('account.settings.email') }}
            </div>
            <div class="mt-0.5 text-xs text-muted-foreground">
              {{ t('account.settings.emailDesc') }}
            </div>
          </div>
          <Switch v-model:checked="emailNotificationEnabled" :disabled="loading || saving" />
        </div>
      </div>
    </section>

    <!-- 安全与其他设置分区：异常/新设备登录提醒 -->
    <section class="grid gap-3 rounded-2xl bg-[var(--hover)]/80 p-5 sm:p-6">
      <header class="flex items-center gap-3 pb-1">
        <span
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
        >
          <ShieldCheck class="h-4 w-4" />
        </span>
        <div class="min-w-0 grid gap-0.5">
          <h3 class="text-base font-semibold tracking-tight">
            {{ t('account.settings.securityOther') }}
          </h3>
        </div>
      </header>

      <div class="divide-y divide-[var(--divider)] rounded-xl bg-background/70 px-4">
        <div class="flex min-h-[56px] items-center justify-between gap-4 py-3.5">
          <div class="min-w-0">
            <div class="text-sm font-medium">
              {{ t('account.settings.loginAlerts') }}
            </div>
            <div class="mt-0.5 text-xs text-muted-foreground">
              {{ t('account.settings.loginAlertsDesc') }}
            </div>
          </div>
          <Switch v-model:checked="loginAlerts" :disabled="loading || saving" />
        </div>
      </div>
    </section>
    </template>
  </div>
</template>
