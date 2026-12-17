<!--
  账号安全中心页面容器组件：聚合密码修改、两步验证（2FA）、通行密钥（Passkeys）、GitHub 绑定、邮箱更换与注销危险区。
  持续监听 authQueueFor 登录身份变更事件，一旦会话发生切换立即冻结旧表单并提示重新加载，
  通过递增 contentRevision 强制重建全部子表单实例，同时统一承接改密/改邮箱后的清会话跳登录流程。
-->
<script lang="ts" setup>
import { KeyRound, Mail, ShieldCheck } from 'lucide-vue-next';
import SecurityPagePasswordForm from '@/components/SecurityPagePasswordForm.vue';
import SecurityPageEmail from '@/components/SecurityPageEmail.vue';
import SecurityPageTwoFactor from '@/components/SecurityPageTwoFactor.vue';
import SecurityPagePasskeys from '@/components/SecurityPagePasskeys.vue';
import SecurityPageGitHub from '@/components/SecurityPageGitHub.vue';
import SecurityPageDangerZone from '@/components/SecurityPageDangerZone.vue';
import { ref, onUnmounted } from 'vue';
import { useNuxtApp } from '#app';
import { authQueueFor } from '@/services/auth-request-queue';
import { Button } from '@/components/ui/button';
import { usePreferenceStore } from '@/stores/user';
import { toast } from 'vue-sonner';

const { t } = useAppLocale();
const localePath = useLocalePath();
const preferenceStore = usePreferenceStore();
const app = useNuxtApp();
const queue = authQueueFor(app);
let disposed = false;
// 记录当前渲染的敏感表单所属认证版本；一旦身份变更即进入过期保护态
let ownerRevision = queue.revision;
const expired = ref(queue.isIdentityChanging);
const changing = ref(queue.isIdentityChanging);
// 递增作为子树 key，在重新打开安全页时强制销毁并重建全部子组件，避免旧状态残留
const contentRevision = ref(0);
const stopObserving = queue.subscribe(() => {
  changing.value = queue.isIdentityChanging;
  if (queue.revision !== ownerRevision) expired.value = true;
});
onUnmounted(() => { disposed = true; stopObserving(); });
/** 在身份切换完成后重新绑定最新认证版本并强制重挂载安全设置各子模块。 */
function reopen(): void {
  if (disposed || changing.value) return;
  ownerRevision = queue.revision;
  contentRevision.value++;
  expired.value = false;
}
/** 密码或邮箱变更触发会话注销后的统一回调：校验版本一致后跳转登录页，失败则弹出提示。 */
async function finishSessionClear(result: {revision: number; ok: boolean}): Promise<void> {
  if (disposed || !preferenceStore.isAuthCurrent(result.revision)) return;
  if (!result.ok) { toast.error(t('account.security.sessionActionFailed')); return; }
  try { await app.runWithContext(() => navigateTo(localePath('/auth/login'))); }
  catch { if (!disposed && preferenceStore.isAuthCurrent(result.revision)) toast.error(t('account.security.sessionActionFailed')); }
}
</script>

<template>
  <div v-if="expired" key="session-expired" role="status" class="grid gap-3 rounded-xl border border-border/60 bg-card p-5">
    <!-- 会话变更保护态：阻止用户在已过期身份下继续操作敏感表单 -->
    <p>{{ t('account.security.sessionChanged') }}</p>
    <Button :disabled="changing" class="w-fit" @click="reopen">
      {{ t('account.security.reopen') }}
    </Button>
  </div>
  <div v-else :key="'security-' + contentRevision" class="space-y-6">
    <!-- 密码重置区块 -->
    <section
      class="rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header class="mb-5 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
        >
          <KeyRound class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h2 class="text-base font-semibold tracking-tight">
            {{ t('account.security.securityPage.password.title') }}
          </h2>
          <p class="text-xs text-muted-foreground">
            {{ t('account.security.securityPage.password.description') }}
          </p>
        </div>
      </header>
      <SecurityPagePasswordForm :on-session-cleared="finishSessionClear" />
    </section>

    <!-- 两步验证（TOTP）区块 -->
    <section
      class="rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header class="mb-5 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
        >
          <ShieldCheck class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h2 class="text-base font-semibold tracking-tight">
            {{ t('account.security.twoFactor.title') }}
          </h2>
          <p class="text-xs text-muted-foreground">
            {{ t('account.security.twoFactor.description') }}
          </p>
        </div>
      </header>
      <SecurityPageTwoFactor />
    </section>

    <!-- 通行密钥与 GitHub OAuth 绑定管理 -->
    <SecurityPagePasskeys />
    <SecurityPageGitHub />

    <!-- 邮箱修改区块 -->
    <section
      class="rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header class="mb-5 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
        >
          <Mail class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h2 class="text-base font-semibold tracking-tight">
            {{ t('account.security.securityPage.email.title') }}
          </h2>
          <p class="text-xs text-muted-foreground">
            {{ t('account.security.securityPage.email.description') }}
          </p>
        </div>
      </header>
      <SecurityPageEmail :on-session-cleared="finishSessionClear" />
    </section>

    <SecurityPageDangerZone />
  </div>
</template>
