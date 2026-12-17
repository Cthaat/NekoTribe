<!--
  找回与重置密码页面（/auth/forgot-password）。
  采用独立分栏布局（layout: false），负责邮箱 6 位 OTP 验证码发送与限流冷却恢复、新密码表单校验及密码重置提交；
  通过 otpRequestVersion 与 authRevision 隔离邮箱变更、卸载及会话并发竞态，重置成功后主动登出旧会话并跳转登录页。
-->
<script setup lang="ts">
// 独立认证页面，不挂载全局导航栏与侧边栏外壳
definePageMeta({
  layout: false
});

import { toTypedSchema } from '@vee-validate/zod';
import { useForm } from 'vee-validate';
import { ref, watch, onUnmounted } from 'vue';
import { otpRetryDelay } from '~/utils/otpRetryAfter';
import * as z from 'zod/v3';
import {
  Cat,
  Eye,
  EyeOff,
  KeyRound,
  ShieldCheck
} from 'lucide-vue-next';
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
import ColorModeIcon from '@/components/ColorModeIcon.vue';
import LanguageTriggerIcon from '@/components/LanguageTriggerIcon.vue';
import LiquidGlassBadge from '@/components/glass/LiquidGlassBadge.vue';
import LiquidGlassCard from '@/components/glass/LiquidGlassCard.vue';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { toast as rawToast } from 'vue-sonner';
import {
  v2CreateOtp,
  v2PasswordReset
} from '@/services';
import { usePreferenceStore } from '~/stores/user';
import { navigateTo } from '#app';

const preferenceStore = usePreferenceStore();

const { t } = useAppLocale();

const localePath = useLocalePath();

const description = t('auth.forgotPassword.forgotPasswordPrompt');
useHead({
  title: t('auth.forgotPassword.title'),
  meta: [
    {
      name: 'description',
      content: description
    }
  ]
});

// 6 位验证码槽位数组、服务端颁发的验证会话 ID 及与之绑定的目标邮箱
const value = ref<string[]>([]);
const verificationId = ref('');
const verificationAccount = ref('');
// 递增 OTP 请求版本号与卸载标记，用于在邮箱变更或组件卸载后丢弃延迟返回的异步结果
let otpRequestVersion = 0;
let otpDisposed = false;

const isConfirmPasswordVisible = ref(false);
const isPasswordVisible = ref(false);
const isLoading = ref(false);

const isCaptchaSending = ref(false);
const isOtpRequestBusy = ref(false);
const countdown = ref(60);
const otpError = ref('');
// 每次触发验证码相关错误时递增，驱动 PinInputGroup 播放抖动动效
const otpShakeKey = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;
const email = ref('');

// 封装 sonner toast：除邮箱格式校验错误外，其余错误同步写入内联 otpError 并触发验证码输入抖动提示
const toast = Object.assign(
  (...args: Parameters<typeof rawToast>) => rawToast(...args),
  {
    success: (...args: Parameters<typeof rawToast.success>) => rawToast.success(...args),
    error: (title: string, opts?: { description?: string }) => {
      if (title !== t('auth.forgotPassword.emailInvalid')) {
        const msg = opts?.description || title;
        if (msg) {
          otpError.value = msg;
          otpShakeKey.value++;
        }
      }
      return rawToast.error(title, opts);
    }
  }
);

/** 发码按钮点击入口：清除旧错误并维护按钮忙碌态，防止双击重复请求 */
const handleSendCaptcha = async () => {
  otpError.value = '';
  isOtpRequestBusy.value = true;
  try {
    await sendCaptcha();
  } finally {
    isOtpRequestBusy.value = false;
  }
};

/** 递增 OTP 版本号、作废已获取验证凭证并停止冷却倒计时（用于邮箱改动或卸载清理） */
function resetVerification(): void {
  otpRequestVersion++;
  verificationId.value = '';
  verificationAccount.value = '';
  value.value = [];
  isCaptchaSending.value = false;
  if (timer) clearInterval(timer);
  timer = null;
}

/** 校验组件未卸载、OTP 版本号一致且当前输入邮箱仍与发码目标一致 */
function isOtpCurrent(version: number, account: string): boolean {
  return !otpDisposed && version === otpRequestVersion && email.value.trim() === account;
}

// 同步监听邮箱文本变更：用户一旦修改邮箱立即失效旧验证码，防止凭证与新邮箱错配
watch(() => email.value.trim(), resetVerification, { flush: 'sync' });
onUnmounted(() => { otpDisposed = true; resetVerification(); });

/** 基于目标截止时间戳启动每秒倒计时，避免浏览器后台节流导致的倒计时偏移 */
function beginOtpCooldown(seconds: number, version: number, account: string): void {
  const endsAt = Date.now() + seconds * 1000;
  countdown.value = seconds;
  timer = setInterval(() => {
    if (!isOtpCurrent(version, account)) {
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
 * 向当前邮箱请求密码重置 OTP 验证码：
 * 发码前先重置旧状态并保留上一份同邮箱凭证快照；若触发限流错误（含 Retry-After），
 * 则恢复旧的有效凭证并按服务端返回时长进入冷却，避免用户已收到的验证码失效。
 */
async function sendCaptcha(): Promise<void> {
  if (isCaptchaSending.value || isLoading.value || otpDisposed) return;
  const account = email.value.trim();
  if (!account) return;
  if (!z.string().email().safeParse(account).success) {
    toast.error(t('auth.forgotPassword.emailInvalid'));
    return;
  }
  const previous = { id: verificationId.value, account: verificationAccount.value, code: [...value.value] };
  resetVerification();
  const version = otpRequestVersion;
  isCaptchaSending.value = true;
  countdown.value = 60;

  try {
    const response = await v2CreateOtp({
      account,
      type: 'password_reset',
      channel: 'email'
    });
    if (!isOtpCurrent(version, account)) return;
    // 防异常响应：必须核对服务端回显的账号匹配且 verificationId 非空
    if (response.account !== account || !response.verificationId?.trim()) throw new Error(t('auth.forgotPassword.captchaSendError'));
    verificationId.value = response.verificationId;
    verificationAccount.value = account;

    toast.success(t('auth.forgotPassword.captchaSent'), {
      description: t(
        'auth.forgotPassword.captchaSentDescription'
      )
    });

    beginOtpCooldown(60, version, account);
  } catch (error) {
    if (!isOtpCurrent(version, account)) return;
    // 解析 429 限流响应中的冷却秒数：保留原同邮箱凭证并按服务端退避时长倒计时
    const retry = otpRetryDelay(error);
    if (retry !== null) {
      if (previous.id && previous.account === account) {
        verificationId.value = previous.id;
        verificationAccount.value = previous.account;
        value.value = previous.code;
      }
      beginOtpCooldown(retry, version, account);
    }
    const message =
      error instanceof Error
        ? error.message
        : t('auth.forgotPassword.unknownError');
    toast.error(t('auth.forgotPassword.captchaSendError'), {
      description: message
    });
  } finally {
    if (isOtpCurrent(version, account) && !timer) isCaptchaSending.value = false;
  }
}

// 重置密码表单校验规则：校验邮箱格式、新密码最小长度及二次确认一致性
const forgotPasswordFormSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email(t('auth.forgotPassword.emailInvalid')),
    newPassword: z.string().trim().min(6, {
      message: t('auth.forgotPassword.passwordTooShort')
    }),
    confirmPassword: z.string().trim().min(6, {
      message: t('auth.forgotPassword.passwordTooShort')
    }),
    captcha: z.string()
  })
  .refine(
    data => data.newPassword === data.confirmPassword,
    {
      message: t('auth.forgotPassword.passwordMismatch'),
      path: ['confirmPassword']
    }
  );
type ForgotPasswordFormValues = z.infer<
  typeof forgotPasswordFormSchema
>;

const { handleSubmit } = useForm<ForgotPasswordFormValues>({
  validationSchema: toTypedSchema(forgotPasswordFormSchema),
  initialValues: {
    email: '',
    newPassword: '',
    confirmPassword: '',
    captcha: ''
  }
});

/**
 * 表单提交处理器：
 * 核对当前邮箱已获取匹配的 verificationId 后执行密码重置；
 * 重置成功后在 finally 中强制注销本地可能残留的旧登录态，再延时 2 秒跳转至登录页。
 */
const onSubmit = handleSubmit(
  async (values: ForgotPasswordFormValues): Promise<void> => {
    if (isLoading.value || otpDisposed) return;
    const authRevision = preferenceStore.authRevision();
    const otpVersion = otpRequestVersion, account = values.email.trim();
    isLoading.value = true;
    let resetSucceeded = false;
    try {
      // 必须存在与当前提交邮箱一致的验证凭证，避免跳过发码或串用旧邮箱凭证
      if (!verificationId.value || verificationAccount.value !== values.email.trim()) {
        throw new Error(
          t('auth.forgotPassword.captchaSendError')
        );
      }
      await v2PasswordReset({
        email: values.email,
        verificationId: verificationId.value,
        code: value.value.join(''),
        newPassword: values.newPassword
      });
      resetSucceeded = true;
      if (!isOtpCurrent(otpVersion, account) || !preferenceStore.isAuthCurrent(authRevision)) return;
      toast.success(
        t('auth.forgotPassword.resetPasswordSuccess'),
        {
          description: t(
            'auth.forgotPassword.resetPasswordSuccessDescription'
          )
        }
      );
    } catch (error) {
      if (!isOtpCurrent(otpVersion, account) || !preferenceStore.isAuthCurrent(authRevision)) return;
      const message =
        error instanceof Error
          ? error.message
          : t('auth.forgotPassword.unknownError');
      toast.error(
        t('auth.forgotPassword.resetPasswordError'),
        {
          description: message
        }
      );
    } finally {
      try {
        if (!resetSucceeded || !isOtpCurrent(otpVersion, account)) return;
        // 密码已变更：清理本地当前会话并在确认鉴权版本未漂移后延时跳转登录页
        const result = await preferenceStore.logoutCurrentSession(authRevision);
        if (!result || !preferenceStore.isAuthCurrent(result.revision)) return;
        if (!result.ok) throw result.error;
        setTimeout(() => {
          if (preferenceStore.isAuthCurrent(result.revision)) {
            navigateTo(localePath('auth-login'));
          }
        }, 2000);
      } catch {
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
  <div class="relative grid min-h-svh w-full overflow-x-clip bg-background lg:grid-cols-2">
    <!-- Left: Form column -->
    <div class="flex min-w-0 flex-col gap-4 p-4 sm:p-6 md:p-10">
      <div class="flex items-center justify-between gap-2">
        <NuxtLink
          :to="localePath('/')"
          class="flex items-center gap-2 font-medium"
        >
          <div
            class="flex h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-foreground"
          >
            <Cat class="size-4" />
          </div>
          <span class="text-sm font-semibold">{{ t('app.brand.name') }}</span>
        </NuxtLink>
        <div class="flex shrink-0 items-center gap-1.5">
          <LanguageTriggerIcon />
          <ColorModeIcon />
        </div>
      </div>

      <div class="flex min-w-0 flex-1 items-center justify-center">
        <div class="w-full max-w-md">
          <Card class="bento-card p-6 sm:p-8">
            <CardHeader class="space-y-1 px-0 text-center">
              <div
                class="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-[var(--primary-soft)]"
              >
                <KeyRound class="h-5 w-5 text-primary" />
              </div>
              <CardTitle
                class="text-2xl font-semibold tracking-tight"
              >
                {{ t('auth.forgotPassword.title') }}
              </CardTitle>
              <CardDescription class="text-balance">
                {{ t('auth.forgotPassword.forgotPasswordPrompt') }}
              </CardDescription>
            </CardHeader>

            <CardContent class="px-0">
              <form class="grid gap-5" @submit="onSubmit">
                <FormField
                  v-slot="{ componentField }"
                  name="email"
                >
                  <FormItem>
                    <FormLabel>{{
                      t('auth.forgotPassword.email')
                    }}</FormLabel>
                    <FormControl>
                      <Input
                        type="text"
                        autocomplete="email"
                        :disabled="isLoading"
                        :placeholder="
                          t('auth.forgotPassword.emailPlaceholder')
                        "
                        class="h-11 rounded-[14px] border-0 bg-secondary shadow-none dark:bg-secondary"
                        v-bind="componentField"
                        v-model="email"
                      />
                    </FormControl>
                    <FormDescription class="text-[11px]">
                      {{
                        t('auth.forgotPassword.emailDescription')
                      }}
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                </FormField>

                <FormField
                  v-slot="{ componentField }"
                  name="newPassword"
                >
                  <FormItem>
                    <FormLabel>{{
                      t('auth.forgotPassword.newPassword')
                    }}</FormLabel>
                    <FormControl>
                      <div class="relative">
                        <Input
                          :type="
                            isPasswordVisible ? 'text' : 'password'
                          "
                          autocomplete="new-password"
                          :disabled="isLoading"
                          :placeholder="
                            t(
                              'auth.forgotPassword.newPasswordPlaceholder'
                            )
                          "
                          class="h-11 rounded-[14px] border-0 bg-secondary pr-10 shadow-none dark:bg-secondary"
                          v-bind="componentField"
                        />
                        <button
                          type="button"
                          :aria-label="t('common.togglePasswordVisibility')"
                          :aria-pressed="isPasswordVisible"
                          class="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          @click="
                            isPasswordVisible = !isPasswordVisible
                          "
                        >
                          <component
                            :is="isPasswordVisible ? EyeOff : Eye"
                            class="h-4 w-4"
                          />
                        </button>
                      </div>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                </FormField>

                <FormField
                  v-slot="{ componentField }"
                  name="confirmPassword"
                >
                  <FormItem>
                    <FormLabel>{{
                      t('auth.forgotPassword.confirmPassword')
                    }}</FormLabel>
                    <FormControl>
                      <div class="relative">
                        <Input
                          :type="
                            isConfirmPasswordVisible
                              ? 'text'
                              : 'password'
                          "
                          autocomplete="new-password"
                          :disabled="isLoading"
                          :placeholder="
                            t(
                              'auth.forgotPassword.confirmPasswordPlaceholder'
                            )
                          "
                          class="h-11 rounded-[14px] border-0 bg-secondary pr-10 shadow-none dark:bg-secondary"
                          v-bind="componentField"
                        />
                        <button
                          type="button"
                          :aria-label="t('common.togglePasswordVisibility')"
                          :aria-pressed="isConfirmPasswordVisible"
                          class="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          @click="
                            isConfirmPasswordVisible =
                              !isConfirmPasswordVisible
                          "
                        >
                          <component
                            :is="
                              isConfirmPasswordVisible ? EyeOff : Eye
                            "
                            class="h-4 w-4"
                          />
                        </button>
                      </div>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                </FormField>

                <!-- 6 位邮箱一次性验证码输入槽与带冷却倒计时的发码按钮 -->
                <FormField
                  v-slot="{ componentField }"
                  name="captcha"
                >
                  <FormItem>
                    <div
                      class="bento-tile grid gap-2 p-4"
                    >
                      <FormLabel
                        class="flex items-center gap-2 text-sm font-medium"
                      >
                        <ShieldCheck class="h-4 w-4 text-primary" />
                        {{ t('auth.forgotPassword.captcha') }}
                      </FormLabel>
                      <div
                        class="grid w-full min-w-0 gap-2 sm:flex sm:items-center"
                      >
                        <FormControl>
                          <PinInput
                            id="captcha"
                            v-model="value"
                            class="justify-center sm:flex-1 sm:justify-start"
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
                          variant="secondary"
                          @click="handleSendCaptcha"
                          :disabled="isOtpRequestBusy || isCaptchaSending || isLoading"
                          :loading="isOtpRequestBusy"
                          :loading-label="t('auth.forgotPassword.sendCaptcha')"
                          class="h-11 w-full rounded-full bg-card hover:bg-accent tabular-nums sm:w-auto sm:min-w-[8.75rem]"
                        >
                          <span v-if="isCaptchaSending" class="tabular-nums">
                            {{ countdown }}
                            {{
                              t(
                                'auth.forgotPassword.captchaSentSecondDescription'
                              )
                            }}
                          </span>
                          <span v-else>
                            {{ t('auth.forgotPassword.sendCaptcha') }}
                          </span>
                        </AppButton>
                      </div>
                      <p v-if="otpError" role="alert" class="mt-1.5 text-xs font-medium text-destructive">
                        {{ otpError }}
                      </p>
                      <FormMessage />
                    </div>
                  </FormItem>
                </FormField>

                <AppButton
                  type="submit"
                  class="h-11 w-full rounded-full font-semibold"
                  :loading="isLoading"
                  :loading-label="
                    t('auth.forgotPassword.resetPassword')
                  "
                >
                  {{ t('auth.forgotPassword.resetPassword') }}
                </AppButton>

                <div
                  class="after:border-border relative text-center text-xs after:absolute after:inset-0 after:top-1/2 after:z-0 after:flex after:items-center after:border-t"
                >
                  <span
                    class="bg-card text-muted-foreground relative z-10 px-2"
                  >
                    {{ t('auth.forgotPassword.haveAccount') }}
                  </span>
                </div>

                <NuxtLink
                  :to="localePath('auth-login')"
                  class="pressable inline-flex h-11 w-full items-center justify-center rounded-full bg-secondary px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {{ t('auth.forgotPassword.loginPrompt') }}
                </NuxtLink>
              </form>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>

    <!-- Right: Decorative showcase column -->
    <div class="liquid-glass-stage relative hidden overflow-hidden bg-secondary/70 bg-subtle-grid p-10 lg:flex lg:items-center lg:justify-center">
      <div class="relative">
        <LiquidGlassCard :blur="8" :tint="0.76" class="flex size-44 items-center justify-center">
          <div
            class="flex size-24 items-center justify-center rounded-[22px] bg-[var(--primary-soft)] shadow-inner"
          >
            <KeyRound class="size-12 text-primary" />
          </div>
        </LiquidGlassCard>
        <LiquidGlassBadge label="Auth" class="absolute -top-2.5 -right-2.5" />
      </div>
      <div class="absolute bottom-8 left-8 right-8 z-10">
        <LiquidGlassCard :blur="10" :tint="0.82" class="rounded-[26px] p-6">
          <blockquote class="space-y-2">
            <p
              class="text-[17px] font-medium leading-[1.62] text-foreground/90"
            >
              &ldquo;{{ t('app.brand.tagline') }}&rdquo;
            </p>
            <footer class="text-sm text-[var(--ink-tertiary)]">
              — {{ t('app.brand.name') }}
            </footer>
          </blockquote>
        </LiquidGlassCard>
      </div>
    </div>
  </div>
</template>
