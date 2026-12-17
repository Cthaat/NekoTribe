<!--
  安全中心 GitHub OAuth 账号绑定管理组件：支持查询当前绑定状态、弹窗授权绑定及解绑操作。
  绑定流程在用户点击同步上下文中打开 OAuth 弹窗以规避拦截，通过 AbortController 支持用户手动取消，
  并借助 authQueueFor 版本号隔离确保切换身份后不再写入旧账号的绑定结果。
-->
<script setup lang="ts">
import { onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { Github } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { bindGitHub, getGitHubLink, openGitHubWindow, unlinkGitHub } from '@/api/v2/github-oauth';
import type { GitHubLink } from '@/api/v2/github-oauth';
import { authQueueFor } from '@/services/auth-request-queue';

const { t } = useAppLocale();
const app = useNuxtApp();
const queue = authQueueFor(app);
// 捕获组件创建时的认证版本，所有异步绑定/解绑回调均需校验仍属同一身份
const revision = queue.revision;
const loaded = ref(false);
const busy = ref(false);
const feedback = ref('');
const link = ref<GitHubLink | null>(null);
// 正在进行的 OAuth 弹窗绑定控制器，非空时界面展示等待态与取消按钮
const binding = shallowRef<AbortController | null>(null);
let disposed = false;
/** 确认组件未卸载且认证版本未发生变更。 */
const current = () => !disposed && !queue.isIdentityChanging && queue.revision === revision;

/** 从未知异常对象中安全提取 HTTP statusCode（如 503 服务不可用、409 冲突）。 */
function statusOf(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number') return error.statusCode;
}

/** 拉取当前账号的 GitHub 绑定状态。 */
async function refresh() {
  if (!current() || busy.value) return;
  busy.value = true;
  feedback.value = '';
  try {
    const result = await app.runWithContext(getGitHubLink);
    if (current()) { link.value = result; loaded.value = true; }
  } catch (error) {
    if (current()) feedback.value = statusOf(error) === 503 ? 'githubOAuth.unavailable' : 'githubOAuth.loadFailed';
  } finally { if (current()) busy.value = false; }
}

/** 启动 GitHub OAuth 绑定：必须在点击事件同步阶段打开弹窗，结束后统一关闭弹窗并清理控制器。 */
async function bind() {
  if (!current() || busy.value || !loaded.value || link.value) return;
  let popup: ReturnType<typeof openGitHubWindow>;
  try { popup = openGitHubWindow(); }
  catch { feedback.value = 'githubOAuth.popupBlocked'; return; }

  const controller = new AbortController();
  binding.value = controller;
  busy.value = true;
  feedback.value = '';
  try {
    const result = await app.runWithContext(() => bindGitHub({ current, signal: controller.signal, open: popup.open }));
    if (!current() || controller.signal.aborted) return;
    link.value = result;
    feedback.value = 'githubOAuth.linked';
  } catch (error) {
    if (!current() || controller.signal.aborted) return;
    feedback.value = statusOf(error) === 503 ? 'githubOAuth.unavailable' : 'githubOAuth.linkFailed';
  } finally { popup.close(); binding.value = null; if (current()) busy.value = false; }
}

/** 经二次确认后解绑 GitHub；若为唯一登录方式，后端返回 409 并提示需保留至少一种登录方式。 */
async function unlink() {
  const account = link.value;
  if (!current() || busy.value || !account || !window.confirm(t('githubOAuth.confirmUnlink', { login: account.github_login }))) return;
  busy.value = true;
  feedback.value = '';
  try {
    await app.runWithContext(unlinkGitHub);
    if (!current()) return;
    link.value = null;
    feedback.value = 'githubOAuth.unlinked';
  } catch (error) {
    if (current()) feedback.value = statusOf(error) === 409 ? 'passkeys.keepMethod' : 'githubOAuth.unlinkFailed';
  } finally { if (current()) busy.value = false; }
}

onMounted(refresh);
// 卸载时中止可能仍在等待授权回调的绑定流程
onUnmounted(() => { disposed = true; binding.value?.abort(); });
</script>

<template>
  <section class="space-y-4 rounded-xl border border-border/60 bg-card p-5 sm:p-6" :aria-busy="busy">
    <header class="flex items-start gap-3">
      <div class="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
        <Github class="size-4" aria-hidden="true" />
      </div>
      <div class="space-y-1">
        <h2 class="text-base font-semibold tracking-tight">{{ t('githubOAuth.title') }}</h2>
        <p class="text-xs leading-relaxed text-muted-foreground">{{ t('githubOAuth.description') }}</p>
      </div>
    </header>
    <!-- 绑定状态互斥视图：已绑定展示解绑 / 授权等待展示取消 / 未绑定展示发起绑定 / 加载失败展示重试 -->
    <div v-if="link" class="flex items-center justify-between gap-3 rounded-lg border border-border/60 p-3">
      <span class="min-w-0 break-words text-sm font-medium">@{{ link.github_login }}</span>
      <Button variant="outline" type="button" size="sm" :disabled="busy" @click="unlink">{{ t('githubOAuth.unlink') }}</Button>
    </div>
    <div v-else-if="binding" class="flex items-center justify-between gap-3">
      <p class="text-sm text-muted-foreground" role="status">{{ t('githubOAuth.waiting') }}</p>
      <Button variant="outline" type="button" size="sm" @click="binding.abort()">{{ t('common.cancel') }}</Button>
    </div>
    <Button v-else-if="loaded" type="button" size="sm" :disabled="busy" @click="bind">{{ t('githubOAuth.link') }}</Button>
    <Button v-else-if="!busy && feedback" type="button" variant="outline" size="sm" @click="refresh">{{ t('common.retry') }}</Button>
    <p v-if="feedback" role="status" class="text-sm text-muted-foreground">{{ t(feedback) }}</p>
  </section>
</template>
