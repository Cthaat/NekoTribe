<!--
  安全中心密码重置表单组件：向当前账号绑定邮箱发送 6 位 OTP 验证码并提交新密码。
  通过 otpRequestVersion、绑定邮箱及 authRevision 校验防止过期验证码或跨身份误提交，支持限流冷却恢复，
  改密成功后主动登出当前会话并通过 onSessionCleared（或 2 秒后跳转登录页）要求重新登录。
-->
<script setup lang="ts">
import { toTypedSchema } from '@vee-validate/zod';
import { useForm } from 'vee-validate';
import { ref, watch, onUnmounted } from 'vue';
import { otpRetryDelay } from '~/utils/otpRetryAfter';
import * as z from 'zod/v3';
import { Eye, EyeOff } from 'lucide-vue-next';
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage
} from '@/components/ui/form';
import {
  PinInput,
  PinInputGroup,
  PinInputSlot
} from '@/components/ui/pin-input';
import AppButton from '@/components/app/AppButton.vue';
import { Input } from '@/components/ui/input';
import { toast as rawToast } from 'vue-sonner';
import {
  v2CreateOtp,
  v2PasswordReset
} from '@/services';
import { usePreferenceStore } from '~/stores/user';

const preferenceStore = usePreferenceStore();
// 父容器 SecurityPage 可传入会话清理回调，统一处理登出后的页面跳转
const props = defineProps<{onSessionCleared?: (result: {revision: number; ok: boolean}) => void}>();
const ownerRevision = preferenceStore.authRevision();
const { t } = useAppLocale();
const localePath = useLocalePath();

// OTP 验证码及绑定的校验凭据上下文
const value = ref<string[]>([]);
const verificationId = ref('');
const verificationAccount = ref('');
const verificationAuthRevision = ref<number | null>(null);
// 单调递增版本号，用于作废过期的 OTP 请求与倒计时
let otpRequestVersion = 0;
let otpDisposed = false;

const isConfirmPasswordVisible = ref(false);
const isPasswordVisible = ref(false);
const isLoading = ref(false);

const isCaptchaSending = ref(false);
const isOtpRequestBusy = ref(false);
const countdown = ref(60);
const otpError = ref('');
// 递增驱动 PinInputGroup 错误抖动动效
const otpShakeKey = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;

// 包装 toast.error：同步将错误文案反馈到内联 otpError 并触发 6 位验证码框抖动提示
const toast = Object.assign(
  (...args: Parameters<typeof rawToast>) => rawToast(...args),
  {
    success: (...args: Parameters<typeof rawToast.success>) => rawToast.success(...args),
    error: (title: string, opts?: { description?: string }) => {
      const msg = opts?.description || title;
      if (msg) {
        otpError.value = msg;
        otpShakeKey.value++;
      }
      return rawToast.error(title, opts);
    }
  }
);

/** 发送验证码按钮点击包装：控制按钮 loading 态并清空上一次错误提示。 */
const handleSendCaptcha = async () => {
  otpError.value = '';
  isOtpRequestBusy.value = true;
  try {
    await sendCaptcha();
  } finally {
    isOtpRequestBusy.value = false;
  }
};

/** 递增请求版本号以作废在途验证上下文，同时清空已填验证码与倒计时定时器。 */
function resetVerification(): void {
  otpRequestVersion++;
  verificationId.value = '';
  verificationAccount.value = '';
  verificationAuthRevision.value = null;
  value.value = [];
  isCaptchaSending.value = false;
  if (timer) clearInterval(timer);
  timer = null;
}

/** 核验当前异步回调是否仍对应存活组件、同一认证版本、最新 OTP 版本以及当前账号邮箱。 */
function isOtpCurrent(version: number, account: string, authRevision: number): boolean {
  return !otpDisposed && preferenceStore.isAuthCurrent(ownerRevision) && version === otpRequestVersion &&
    preferenceStore.preferences.user.email.trim() === account && preferenceStore.isAuthCurrent(authRevision);
}

// 账号绑定邮箱变更时同步清空旧验证码；组件卸载时擦除表单内的明文密码与 OTP
watch(() => preferenceStore.preferences.user.email, resetVerification, { flush: 'sync' });
onUnmounted(() => { otpDisposed = true; resetVerification(); resetForm({values: {newPassword: '', confirmPassword: '', captcha: ''}}); });

/** 基于目标截止时间计算剩余冷却秒数，避免标签页切后台后 setInterval 漂移。 */
function beginOtpCooldown(seconds: number, version: number, account: string, authRevision: number): void {
  const endsAt = Date.now() + seconds * 1000;
  countdown.value = seconds;
  timer = setInterval(() => {
    if (!isOtpCurrent(version, account, authRevision)) {
      if (version === otpRequestVersion) resetVerification();
      return;
    }
    countdown.value = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    if (countdown.value === 0) {
      isCaptchaSending.value = false;
      if (timer) clearInterval(timer);
      timer = null;
    }
  }, 1000);
}

/**
 * 向当前登录账号邮箱发送改密 OTP：
 * 若触发后端频率限制（Retry-After），恢复同账号同邮箱下的上一条有效 verificationId 并按限流秒数倒计时。
 */
async function sendCaptcha(): Promise<void> {
  if (isCaptchaSending.value || isLoading.value || otpDisposed || !preferenceStore.isAuthCurrent(ownerRevision)) return;
  const account = preferenceStore.preferences.user.email.trim();
  if (!account) return;
  const previous = { id: verificationId.value, account: verificationAccount.value, code: [...value.value], revision: verificationAuthRevision.value };
  resetVerification();
  const version = otpRequestVersion, authRevision = preferenceStore.authRevision();
  isCaptchaSending.value = true;
  countdown.value = 60;

  try {
    const response = await v2CreateOtp({
      account,
      type: 'password_reset',
      channel: 'email'
    });
    if (!isOtpCurrent(version, account, authRevision)) return;
    if (response.account !== account || !response.verificationId?.trim()) {
      throw new Error(t('account.security.securityPage.password.captchaSendError'));
    }
    verificationId.value = response.verificationId;
    verificationAccount.value = account;
    verificationAuthRevision.value = authRevision;

    toast.success(
      t('account.security.securityPage.password.captchaSent'),
      {
        description: t(
          'account.security.securityPage.password.captchaSentDescription'
        )
      }
    );

    beginOtpCooldown(60, version, account, authRevision);
  } catch (error) {
    if (!isOtpCurrent(version, account, authRevision)) return;
    // 命中限流时恢复上一轮未失效的 OTP 凭据，并按服务端要求进入冷却
    const retry = otpRetryDelay(error);
    if (retry !== null) {
      if (previous.id && previous.account === account && previous.revision === authRevision) {
        verificationId.value = previous.id;
        verificationAccount.value = previous.account;
        value.value = previous.code;
        verificationAuthRevision.value = authRevision;
      }
      beginOtpCooldown(retry, version, account, authRevision);
    }
    const message =
      error instanceof Error
        ? error.message
        : t('account.security.securityPage.password.unknownError');
    toast.error(
      t('account.security.securityPage.password.captchaSendError'),
      { description: message }
    );
  } finally {
    if (version === otpRequestVersion && !timer) isCaptchaSending.value = false;
  }
}

// 密码表单校验：新密码与确认密码至少 6 位且必须一致
const passwordChangeFormSchema = z
  .object({
    newPassword: z.string().trim().min(6, {
      message: t(
        'account.security.securityPage.password.passwordTooShort'
      )
    }),
    confirmPassword: z.string().trim().min(6, {
      message: t(
        'account.security.securityPage.password.passwordTooShort'
      )
    }),
    captcha: z.string()
  })
  .refine(data => data.newPassword === data.confirmPassword, {
    message: t(
      'account.security.securityPage.password.passwordMismatch'
    ),
    path: ['confirmPassword']
  });
type PasswordChangeFormValues = z.infer<
  typeof passwordChangeFormSchema
>;

const { handleSubmit, resetForm } = useForm<PasswordChangeFormValues>({
  validationSchema: toTypedSchema(passwordChangeFormSchema),
  initialValues: {
    newPassword: '',
    confirmPassword: '',
    captcha: ''
  }
});

/** 提交密码重置：核验 OTP 绑定上下文一致后更新密码，成功后注销当前会话并触发跳登录。 */
const onSubmit = handleSubmit(
  async (values: PasswordChangeFormValues): Promise<void> => {
    if (isLoading.value || otpDisposed || !preferenceStore.isAuthCurrent(ownerRevision)) return;
    const authRevision = preferenceStore.authRevision();
    const otpVersion = otpRequestVersion, account = preferenceStore.preferences.user.email.trim();
    isLoading.value = true;
    let mutationSucceeded = false;
    try {
      // 提交前二次校验 OTP 凭据与当前邮箱、认证版本完全匹配
      if (!isOtpCurrent(otpVersion, account, authRevision) || !verificationId.value ||
          verificationAccount.value !== account || verificationAuthRevision.value !== authRevision) {
        throw new Error(
          t(
            'account.security.securityPage.password.captchaSendError'
          )
        );
      }
      await v2PasswordReset({
        email: account,
        verificationId: verificationId.value,
        code: value.value.join(''),
        newPassword: values.newPassword
      });
      mutationSucceeded = true;
      if (!isOtpCurrent(otpVersion, account, authRevision)) return;
      toast.success(
        t(
          'account.security.securityPage.password.resetPasswordSuccess'
        ),
        {
          description: t(
            'account.security.securityPage.password.resetPasswordSuccessDescription'
          )
        }
      );
    } catch (error) {
      if (!isOtpCurrent(otpVersion, account, authRevision)) return;
      const message =
        error instanceof Error
          ? error.message
          : t(
              'account.security.securityPage.password.unknownError'
            );
      toast.error(
        t(
          'account.security.securityPage.password.resetPasswordError'
        ),
        { description: message }
      );
    } finally {
      try {
        // 密码修改成功后强制登出旧会话，避免旧令牌继续有效
        if (!mutationSucceeded || !isOtpCurrent(otpVersion, account, authRevision)) return;
        const finish = props.onSessionCleared;
        const result = await preferenceStore.logoutCurrentSession(authRevision);
        if (finish && result) { finish(result); return; }
        if (otpDisposed || !result || !preferenceStore.isAuthCurrent(result.revision)) return;
        if (!result.ok) throw result.error;
        setTimeout(() => {
          if (!otpDisposed && preferenceStore.isAuthCurrent(result.revision)) {
            navigateTo(localePath('auth-login'));
          }
        }, 2000);
      } catch {
        if (otpDisposed) return;
        toast.error(
          t('account.security.securityPage.password.logoutError')
        );
      } finally {
        isLoading.value = false;
      }
    }
  }
);
</script>

<template>
  <form class="grid gap-5" @submit="onSubmit">
    <FormField v-slot="{ componentField }" name="newPassword">
      <FormItem class="grid gap-2">
        <FormLabel class="text-xs font-medium">
          {{
            t(
              'account.security.securityPage.password.newPassword'
            )
          }}
        </FormLabel>
        <div class="relative">
          <FormControl>
            <Input
              :type="isPasswordVisible ? 'text' : 'password'"
              :placeholder="
                t(
                  'account.security.securityPage.password.newPassword'
                )
              "
              v-bind="componentField"
              class="h-9 pr-10 shadow-xs"
            />
          </FormControl>
          <button
            type="button"
            class="absolute inset-y-0 right-0 flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition hover:text-foreground"
            @click="isPasswordVisible = !isPasswordVisible"
          >
            <Eye v-if="!isPasswordVisible" class="h-4 w-4" />
            <EyeOff v-else class="h-4 w-4" />
            <span class="sr-only">Toggle password visibility</span>
          </button>
        </div>
        <FormDescription class="text-[11px] text-muted-foreground">
          {{
            t(
              'account.security.securityPage.password.newPasswordDescription'
            )
          }}
        </FormDescription>
        <FormMessage class="text-[11px]" />
      </FormItem>
    </FormField>

    <FormField v-slot="{ componentField }" name="confirmPassword">
      <FormItem class="grid gap-2">
        <FormLabel class="text-xs font-medium">
          {{
            t(
              'account.security.securityPage.password.confirmPassword'
            )
          }}
        </FormLabel>
        <div class="relative">
          <FormControl>
            <Input
              :type="
                isConfirmPasswordVisible ? 'text' : 'password'
              "
              :placeholder="
                t(
                  'account.security.securityPage.password.confirmPassword'
                )
              "
              v-bind="componentField"
              class="h-9 pr-10 shadow-xs"
            />
          </FormControl>
          <button
            type="button"
            class="absolute inset-y-0 right-0 flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition hover:text-foreground"
            @click="
              isConfirmPasswordVisible = !isConfirmPasswordVisible
            "
          >
            <Eye
              v-if="!isConfirmPasswordVisible"
              class="h-4 w-4"
            />
            <EyeOff v-else class="h-4 w-4" />
            <span class="sr-only">Toggle password visibility</span>
          </button>
        </div>
        <FormDescription class="text-[11px] text-muted-foreground">
          {{
            t(
              'account.security.securityPage.password.confirmPasswordDescription'
            )
          }}
        </FormDescription>
        <FormMessage class="text-[11px]" />
      </FormItem>
    </FormField>

    <!-- 6 位邮箱验证码与发送冷却控制 -->
    <FormField name="captcha">
      <FormItem class="grid gap-2">
        <FormLabel class="text-xs font-medium">
          {{
            t('account.security.securityPage.password.captcha')
          }}
        </FormLabel>
        <div
          class="flex w-full flex-col items-stretch gap-2 sm:flex-row sm:items-center"
        >
          <FormControl>
            <PinInput
              id="captcha"
              v-model="value"
              placeholder="○"
              @update:model-value="otpError = ''"
            >
              <PinInputGroup :invalid="Boolean(otpError)" :shake-key="otpShakeKey">
                <PinInputSlot
                  v-for="(id, index) in 6"
                  :key="id"
                  :index="index"
                />
              </PinInputGroup>
            </PinInput>
          </FormControl>
          <AppButton
            type="button"
            :disabled="isOtpRequestBusy || isCaptchaSending || isLoading"
            :loading="isOtpRequestBusy"
            :loading-label="t('account.security.securityPage.password.sendCaptcha')"
            class="h-9 w-full rounded-md tabular-nums shadow-xs sm:w-36"
            @click="handleSendCaptcha"
          >
            <span v-if="isCaptchaSending" class="tabular-nums">
              {{
                countdown +
                t(
                  'account.security.securityPage.password.captchaSecondsLeft'
                )
              }}
            </span>
            <span v-else>
              {{
                t(
                  'account.security.securityPage.password.sendCaptcha'
                )
              }}
            </span>
          </AppButton>
        </div>
        <p v-if="otpError" role="alert" class="mt-1 text-xs font-medium text-destructive">
          {{ otpError }}
        </p>
        <FormMessage class="text-[11px]" />
      </FormItem>
    </FormField>

    <div class="flex justify-start gap-2 pt-1">
      <AppButton
        type="submit"
        :loading="isLoading"
        :loading-label="
          t(
            'account.security.securityPage.password.resetPassword'
          )
        "
        class="h-9 w-full rounded-md shadow-xs sm:w-fit"
      >
        {{
          t(
            'account.security.securityPage.password.resetPassword'
          )
        }}
      </AppButton>
    </div>
  </form>
</template>
