<!--
  安全中心通行密钥（WebAuthn Passkeys）管理组件：支持列举已注册密钥、录入新密钥及删除已有密钥。
  按 Unicode 码点限制密钥备注名长度（最多 80 字符），在组件卸载时主动取消未完成的系统认证弹窗，
  并通过 authQueueFor 版本校验避免切换账号后跨身份写入密钥列表。
-->
<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { Fingerprint } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cancelPasskeyPrompt, deletePasskey, listPasskeys, passkeyCancelled, registerPasskey, supportsPasskeys } from '@/api/v2/passkeys';
import type { PasskeySummary } from '@/api/v2/passkeys';
import { authQueueFor } from '@/services/auth-request-queue';

const { t, locale } = useAppLocale();
const app = useNuxtApp();
const identity = authQueueFor(app);
// 锁定挂载时的认证版本，确保异步注册/删除结果仅作用于原账号
const revision = identity.revision;
const items = ref<PasskeySummary[]>([]);
const label = ref('');
const busy = ref(false);
// 当前浏览器环境是否支持 WebAuthn Passkeys
const supported = ref(false);
// 标记首次列表拉取已成功，避免加载失败时误渲染“暂无密钥”或添加表单
const initialized = ref(false);
const status = ref('');
let disposed = false;
// 记录是否正在等待浏览器 WebAuthn 录入弹窗，用于卸载时中止挂起提示
let enrolling = false;
/** 校验组件存活且当前会话版本未改变。 */
const current = () => !disposed && !identity.isIdentityChanging && identity.revision === revision;

/** 安全读取异常对象上的 HTTP statusCode，用于区分 503 服务不可用与 409 冲突。 */
function errorStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number') return error.statusCode;
}

/** 拉取当前账号已绑定的通行密钥摘要列表。 */
async function refresh() {
  if (!current() || busy.value) return;
  busy.value = true;
  status.value = '';
  try {
    const next = await app.runWithContext(listPasskeys);
    if (!current()) return;
    items.value = next;
    initialized.value = true;
  } catch (error) {
    if (current()) status.value = errorStatus(error) === 503 ? 'passkeys.unavailable' : 'passkeys.loadFailed';
  } finally { if (current()) busy.value = false; }
}

/** 发起新通行密钥注册：校验码点长度后调用 WebAuthn 注册流程，用户主动取消弹窗时不报失败。 */
async function add() {
  if (!current() || !supported.value || busy.value || Array.from(label.value.trim()).length > 80) return;
  busy.value = true;
  enrolling = true;
  status.value = '';
  try {
    const item = await app.runWithContext(() => registerPasskey(label.value.trim(), current));
    if (!current()) return;
    // 将新凭证置于顶部并按 credential_id 去重
    items.value = [item, ...items.value.filter(entry => entry.credential_id !== item.credential_id)];
    label.value = '';
    status.value = 'passkeys.added';
  } catch (error) {
    if (!current() || passkeyCancelled(error)) return;
    status.value = errorStatus(error) === 503 ? 'passkeys.unavailable' : 'passkeys.addFailed';
  } finally { enrolling = false; if (current()) busy.value = false; }
}

/** 经用户二次确认后删除指定通行密钥；409 表示这是最后一种登录方式，禁止全部移除。 */
async function remove(item: PasskeySummary) {
  if (!current() || busy.value || !window.confirm(t('passkeys.confirmRemove', { label: item.label }))) return;
  busy.value = true;
  status.value = '';
  try {
    await app.runWithContext(() => deletePasskey(item.credential_id));
    if (!current()) return;
    items.value = items.value.filter(entry => entry.credential_id !== item.credential_id);
    status.value = 'passkeys.removed';
  } catch (error) {
    if (current()) status.value = errorStatus(error) === 409 ? 'passkeys.keepMethod' : 'passkeys.removeFailed';
  } finally { if (current()) busy.value = false; }
}

/** 按当前语言环境格式化通行密钥的创建或最近使用日期。 */
function dateLabel(value: string): string {
  return new Date(value).toLocaleDateString(locale.value);
}

onMounted(() => { supported.value = supportsPasskeys(); void refresh(); });
onUnmounted(() => { disposed = true; if (enrolling) cancelPasskeyPrompt(); });
</script>

<template>
  <section class="space-y-4 rounded-xl border border-border/60 bg-card p-5 sm:p-6" :aria-busy="busy">
    <header class="flex items-start gap-3">
      <div class="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
        <Fingerprint class="size-4" aria-hidden="true" />
      </div>
      <div class="space-y-1">
        <h2 class="text-base font-semibold tracking-tight">{{ t('passkeys.title') }}</h2>
        <p class="text-xs leading-relaxed text-muted-foreground">{{ t('passkeys.description') }}</p>
      </div>
    </header>
    <!-- 已绑定通行密钥列表或空态提示 -->
    <ul v-if="items.length" class="divide-y divide-border rounded-lg border border-border/60">
      <li v-for="item in items" :key="item.credential_id" class="flex items-center justify-between gap-3 px-3 py-2">
        <div class="min-w-0">
          <p class="break-words text-sm font-medium">{{ item.label }}</p>
          <p class="text-xs text-muted-foreground">
            {{ item.last_used_at ? t('passkeys.lastUsed', { date: dateLabel(item.last_used_at) }) : t('passkeys.created', { date: dateLabel(item.created_at) }) }}
          </p>
        </div>
        <Button type="button" variant="ghost" size="sm" :disabled="busy" @click="remove(item)">
          {{ t('passkeys.remove') }}
        </Button>
      </li>
    </ul>
    <p v-else-if="initialized" class="text-sm text-muted-foreground">{{ t('passkeys.empty') }}</p>
    <!-- 新增通行密钥表单 / 初始拉取失败重试 / 浏览器不支持提示 -->
    <form v-if="supported && initialized" class="flex flex-wrap gap-2" @submit.prevent="add">
      <Input
        v-model="label" :aria-label="t('passkeys.label')" :placeholder="t('passkeys.label')"
        maxlength="160" class="min-w-32 flex-1" :disabled="busy" />
      <Button type="submit" :disabled="busy || Array.from(label.trim()).length > 80">
        {{ t('passkeys.add') }}
      </Button>
    </form>
    <Button v-else-if="!initialized && !busy && status" type="button" variant="outline" size="sm" @click="refresh">
      {{ t('common.retry') }}
    </Button>
    <p v-else-if="!supported && initialized" class="text-xs text-muted-foreground">{{ t('passkeys.unsupported') }}</p>
    <p v-if="status" role="status" class="text-sm text-muted-foreground">{{ t(status) }}</p>
  </section>
</template>
