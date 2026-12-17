<!--
  账号注销危险区组件：要求用户输入当前密码与二次确认口令以永久删除账号。
  通过 ownerRevision 校验防止身份切换后误操作，卸载时清空敏感输入，
  删除确认后校验响应字段、重置本地用户偏好与会话状态并跳转至登录页。
-->
<script setup lang="ts">
import { ref, onUnmounted } from 'vue';
import { AlertTriangle, Trash2 } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { v2DeleteMe } from '@/services/account';
import { usePreferenceStore } from '@/stores/user';

const { t } = useAppLocale();
const localePath = useLocalePath();
const preferenceStore = usePreferenceStore();

const password = ref('');
const confirmation = ref('');
const pending = ref(false);
// 锁定挂载时的认证版本号，避免会话切换后触发错误账号注销
const ownerRevision = preferenceStore.authRevision();
let disposed = false;
/** 判断当前组件仍存活且归属于挂载时的登录态。 */
function isCurrent(): boolean { return !disposed && preferenceStore.isAuthCurrent(ownerRevision); }
// 组件销毁时主动擦除内存中的密码与确认文本
onUnmounted(() => { disposed = true; password.value = ''; confirmation.value = ''; });

/** 提交永久删除账号请求：校验必填项、核验服务端删除回执、重置本地状态并跳转登录页。 */
async function deleteAccount(): Promise<void> {
  if (pending.value || !isCurrent()) return;
  if (!password.value.trim() || !confirmation.value.trim()) {
    toast.error(t('account.security.danger.feedback.required'));
    return;
  }

  pending.value = true;
  try {
    const result = await v2DeleteMe({
      password: password.value.trim(),
      confirmation: confirmation.value.trim()
    });
    if (!isCurrent()) return;
    // 防御性核验：确保后端明确确认 deleted=true 且返回合法正整数 userId 才清理本地登录态
    if (result.deleted !== true || !Number.isSafeInteger(result.userId) || result.userId <= 0) throw new Error('Invalid account deletion response');
    preferenceStore.resetToDefaults();
    toast.success(t('account.security.danger.feedback.deleted'));
    await navigateTo(localePath('/auth/login'));
  } catch (error) {
    if (!isCurrent()) return;
    toast.error(t('account.security.danger.feedback.deleteFailed'), {
      description: error instanceof Error ? error.message : undefined
    });
  } finally {
    if (!disposed) pending.value = false;
  }
}
</script>

<template>
  <section
    class="rounded-xl border border-destructive/30 bg-destructive/[0.02] p-5 shadow-none sm:p-6"
  >
    <header class="mb-5 flex items-start gap-3">
      <div
        class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-destructive/10 text-destructive"
      >
        <AlertTriangle class="h-4 w-4" />
      </div>
      <div class="min-w-0 space-y-1">
        <h2 class="text-base font-semibold tracking-tight text-destructive">
          {{ t('account.security.danger.title') }}
        </h2>
        <p class="text-xs text-muted-foreground">
          {{ t('account.security.danger.description') }}
        </p>
      </div>
    </header>

    <div class="grid gap-4">
      <div class="grid gap-2">
        <Label for="delete-account-password" class="text-xs font-medium">
          {{ t('account.security.currentPassword') }}
        </Label>
        <Input
          id="delete-account-password"
          v-model="password"
          type="password"
          autocomplete="current-password"
          :disabled="pending"
          :placeholder="t('account.security.currentPasswordPlaceholder')"
          class="h-9 shadow-xs"
        />
      </div>
      <div class="grid gap-2">
        <Label for="delete-account-confirmation" class="text-xs font-medium">
          {{ t('account.security.danger.confirmation') }}
        </Label>
        <Input
          id="delete-account-confirmation"
          v-model="confirmation"
          :disabled="pending"
          :placeholder="t('account.security.danger.confirmationPlaceholder')"
          class="h-9 shadow-xs"
        />
      </div>
      <Button
        variant="destructive"
        class="h-9 w-full rounded-md shadow-xs sm:w-fit"
        :disabled="pending"
        @click="deleteAccount"
      >
        <Trash2 class="h-3.5 w-3.5" />
        {{ t('account.security.danger.delete') }}
      </Button>
    </div>
  </section>
</template>
