<!--
  用户注册页（独立无侧栏布局）。
  核心流程：通过 Zod + vee-validate 校验账号/个人资料/密码与条款同意状态，结合邮箱 OTP 验证码（含版本号防竞态与限流冷却恢复），
  提交时依次完成验证码核验（v2VerifyOtp）与账号注册（v2Register），成功后跳转至登录页。
-->
<script setup lang="ts">
definePageMeta({
  layout: false
});

import { ref, watch, onUnmounted } from 'vue';
import { otpRetryDelay } from '~/utils/otpRetryAfter';
import { Button } from '@/components/ui/button';
import AppButton from '@/components/app/AppButton.vue';
import ColorModeIcon from '@/components/ColorModeIcon.vue';
import LanguageTriggerIcon from '@/components/LanguageTriggerIcon.vue';
import LiquidGlassBadge from '@/components/glass/LiquidGlassBadge.vue';
import LiquidGlassCard from '@/components/glass/LiquidGlassCard.vue';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import {
  DateFormatter,
  type DateValue,
  getLocalTimeZone
} from '@internationalized/date';
import {
  CalendarIcon,
  Cat,
  Eye,
  EyeOff,
  Mail,
  User,
  Lock,
  ShieldCheck
} from 'lucide-vue-next';
import BirthdayCalendar from '@/components/BirthdayCalendar.vue';
import {
  Popover,
  PopoverContent,
  PopoverTrigger
} from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import * as z from 'zod/v3';
import { toTypedSchema } from '@vee-validate/zod';
import { useForm } from 'vee-validate';
import { toast as rawToast } from 'vue-sonner';
import {
  v2CreateOtp,
  v2Register,
  v2VerifyOtp
} from '@/services';
import {
  PinInput,
  PinInputGroup,
  PinInputSlot
} from '@/components/ui/pin-input';
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage
} from '@/components/ui/form';

import { navigateTo } from '#app';

const { t, locale } = useAppLocale();
const localePath = useLocalePath();

// SEO 元信息：根据当前语言环境注入注册页标题与描述
const description = t('auth.signUp.description');
useHead({
  title: t('auth.signUp.title'),
  meta: [
    {
      name: 'description',
      content: description
    }
  ]
});

// 注册表单校验规则：校验邮箱、基础身份信息、密码长度及两次密码一致性，且必须勾选服务条款
const signUpFormSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email({ message: t('auth.signUp.emailInvalid') }),
    username: z
      .string()
      .trim()
      .min(2, {
        message: t('auth.signUp.usernameRequired')
      }),
    displayName: z
      .string()
      .trim()
      .min(2, {
        message: t('auth.signUp.displayNameRequired')
      }),
    phone: z.string(),
    birthDate: z.custom<DateValue>().optional(),
    location: z.string(),
    bio: z.string(),
    password: z.string().trim().min(6, {
      message: t('auth.signUp.passwordTooShort')
    }),
    confirmPassword: z.string().trim().min(6, {
      message: t('auth.signUp.passwordTooShort')
    }),
    captcha: z.string(),
    agreeToTerms: z.boolean().refine(val => val === true, {
      message: t('auth.signUp.termsNotAgreed')
    })
  })
  .refine(
    data => data.password === data.confirmPassword,
    {
      message: t('auth.signUp.passwordMismatch'),
      path: ['confirmPassword']
    }
  );
type SignUpFormValues = z.infer<typeof signUpFormSchema>;

const form = useForm<SignUpFormValues>({
  validationSchema: toTypedSchema(signUpFormSchema),
  initialValues: {
    email: '',
    username: '',
    displayName: '',
    phone: '',
    birthDate: undefined,
    location: '',
    bio: '',
    password: '',
    confirmPassword: '',
    captcha: '',
    agreeToTerms: false
  }
});

// 表单提交加载态与密码明文切换状态
const isLoading = ref(false);
const showPassword = ref(false);
const showConfirmPassword = ref(false);

// OTP 验证码状态与并发隔离控制：otpRequestVersion 随邮箱变更或重置递增，用于丢弃过期的异步响应
const value = ref<string[]>([]);
const verificationId = ref('');
const verificationAccount = ref('');
let otpRequestVersion = 0;
let otpDisposed = false;

// 验证码发送冷却、请求忙态与错误抖动提示状态
const isCaptchaSending = ref(false);
const isOtpRequestBusy = ref(false);
const countdown = ref(60);
const otpError = ref('');
const otpShakeKey = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;

// 包装 toast.error：除弹出全局提示外，将非邮箱格式类的错误同步到验证码区域并递增 otpShakeKey 触发抖动反馈
const toast = Object.assign(
  (...args: Parameters<typeof rawToast>) => rawToast(...args),
  {
    success: (...args: Parameters<typeof rawToast.success>) => rawToast.success(...args),
    error: (title: string, opts?: { description?: string }) => {
      const msg = opts?.description || title;
      if (msg && msg !== t('auth.signUp.emailInvalid')) {
        otpError.value = msg;
        otpShakeKey.value++;
      }
      return rawToast.error(title, opts);
    }
  }
);

// 发送验证码按钮点击入口：清空旧错误并锁定按钮加载态
const handleSendCaptcha = async () => {
  otpError.value = '';
  isOtpRequestBusy.value = true;
  try {
    await sendCaptcha();
  } finally {
    isOtpRequestBusy.value = false;
  }
};

// 重置当前 OTP 会话：递增版本号使在途请求失效，清空 verificationId/输入码并停止冷却定时器
function resetVerification(): void {
  otpRequestVersion++;
  verificationId.value = '';
  verificationAccount.value = '';
  value.value = [];
  isCaptchaSending.value = false;
  if (timer) clearInterval(timer);
  timer = null;
}

// 校验异步回调是否仍属于当前页面实例、最新 OTP 请求版本及当前邮箱
function isOtpCurrent(version: number, account: string): boolean {
  return !otpDisposed && version === otpRequestVersion && form.values.email.trim() === account;
}

// 邮箱一旦变化即同步重置验证状态，防止用旧邮箱的 verificationId 提交注册
watch(() => form.values.email.trim(), resetVerification, { flush: 'sync' });

// 启动发送冷却倒计时：基于绝对截止时间戳计算剩余秒数，避免后台标签页定时器节流导致倒计时漂移
function beginOtpCooldown(seconds: number, version: number, email: string): void {
  const endsAt = Date.now() + seconds * 1000;
  countdown.value = seconds;
  timer = setInterval(() => {
    if (!isOtpCurrent(version, email)) {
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
 * 向当前填写的邮箱申请注册验证码。
 * - 重置前先快照已有验证信息；若触发服务端频率限制（otpRetryDelay），可恢复同邮箱的原 verificationId 并进入服务端指定的重试冷却。
 * - 每步异步返回后均通过 isOtpCurrent 校验，防止邮箱修改或组件卸载后污染状态。
 */
async function sendCaptcha(): Promise<void> {
  if (isCaptchaSending.value || isLoading.value || otpDisposed) return;
  const previous = { id: verificationId.value, account: verificationAccount.value, code: [...value.value] };
  resetVerification();
  const version = otpRequestVersion, email = form.values.email.trim();
  isCaptchaSending.value = true;
  countdown.value = 60;

  try {
    // 仅在邮箱字段通过校验后才调用后端发码接口
    const { valid, errors } = await form.validateField('email');
    if (!isOtpCurrent(version, email)) return;
    if (!valid) throw new Error(errors[0] || t('auth.signUp.emailInvalid'));
    const response = await v2CreateOtp({
      account: email,
      type: 'register',
      channel: 'email'
    });
    if (!isOtpCurrent(version, email)) return;
    // 核对回执中的邮箱与 verificationId，确保响应与本次申请一致
    if (response.account !== email || !response.verificationId?.trim()) throw new Error(t('auth.signUp.captchaSendError'));
    verificationId.value = response.verificationId;
    verificationAccount.value = email;

    toast.success(t('auth.signUp.captchaSent'), {
      description: t('auth.signUp.captchaSentDescription')
    });

    beginOtpCooldown(60, version, email);
  } catch (error) {
    if (!isOtpCurrent(version, email)) return;
    // 命中限流时解析 Retry-After 秒数：恢复同邮箱之前的验证码上下文并沿用剩余冷却时间
    const retry = otpRetryDelay(error);
    if (retry !== null) {
      if (previous.id && previous.account === email) {
        verificationId.value = previous.id;
        verificationAccount.value = previous.account;
        value.value = previous.code;
      }
      beginOtpCooldown(retry, version, email);
    }
    const message =
      error instanceof Error
        ? error.message
        : t('auth.signUp.unknownError');
    toast.error(t('auth.signUp.captchaSendError'), {
      description: message
    });
  } finally {
    // 若未进入冷却倒计时（例如邮箱校验失败或非限流错误），立即解除发送禁用态
    if (isOtpCurrent(version, email) && !timer) isCaptchaSending.value = false;
  }
}

// 卸载时标记失效并清理定时器，避免离页后的异步回调触发状态更新
onUnmounted(() => {
  otpDisposed = true;
  resetVerification();
});

/**
 * 表单校验通过后的注册提交处理：
 * 1. 确认存在与当前邮箱匹配的 verificationId；
 * 2. 先调用 v2VerifyOtp 完成 6 位验证码核验；
 * 3. 再携带 verificationId 与标准化后的选填字段调用 v2Register，成功后跳转至登录页。
 */
async function onValidSubmit(
  values: SignUpFormValues
): Promise<void> {
  if (isLoading.value || otpDisposed) return;
  isLoading.value = true;
  // 快照表单值并将 DateValue 序列化为字符串，防止提交过程中表单被修改
  const snapshot = { ...values, birthDate: values.birthDate?.toString() };
  const id = verificationId.value, code = value.value.join(''), version = otpRequestVersion;

  try {
    // 必须先成功获取过当前邮箱对应的验证码会话
    if (!id || verificationAccount.value !== snapshot.email.trim()) {
      throw new Error(t('auth.signUp.captchaSendError'));
    }

    // 第一步：核验邮箱 OTP 验证码
    const verified = await v2VerifyOtp({
      account: snapshot.email.trim(),
      type: 'register',
      verificationId: id,
      code
    });
    if (!isOtpCurrent(version, snapshot.email.trim())) return;
    if (verified.verified !== true || verified.account !== snapshot.email.trim()) throw new Error(t('auth.signUp.registerFailed'));

    // 第二步：提交注册资料（空字符串的可选字段转为 undefined 避免写入空值）
    await v2Register({
      email: snapshot.email.trim(),
      username: snapshot.username,
      password: snapshot.password,
      confirmPassword: snapshot.confirmPassword,
      displayName: snapshot.displayName,
      phone: snapshot.phone.trim() || undefined,
      birthDate: snapshot.birthDate,
      location: snapshot.location.trim() || undefined,
      bio: snapshot.bio.trim() || undefined,
      verificationId: id,
      agreeToTerms: snapshot.agreeToTerms
    });
    if (!isOtpCurrent(version, snapshot.email.trim())) return;

    toast(t('auth.signUp.successRegister'), {
      description: t('auth.signUp.redirectToLogin')
    });
    await navigateTo(localePath('/auth/login'));
  } catch (error) {
    if (!isOtpCurrent(version, snapshot.email.trim())) return;
    const message =
      error instanceof Error
        ? error.message
        : t('auth.signUp.unknownError');
    toast.error(t('auth.signUp.registerFailed'), {
      description: message
    });
  } finally {
    isLoading.value = false;
  }
}

// 出生日期展示格式化器（按当前语言选择 zh-CN / en-US）
const df = new DateFormatter(
  locale.value === 'zh' ? 'zh-CN' : 'en-US',
  {
    dateStyle: 'long'
  }
);

const onSubmit = form.handleSubmit(onValidSubmit);

// 桥接 Checkbox 的独立双向绑定值与 vee-validate 表单字段 agreeToTerms
const agreeToTermsValue = ref(false);

watch(agreeToTermsValue, newValue => {
  form.setFieldValue('agreeToTerms', newValue);
});
</script>

<template>
  <div class="relative min-h-svh w-full overflow-x-clip bg-background">
    <!-- 顶部氛围背景光晕层（纯装饰，不响应指针事件） -->
    <div
      aria-hidden="true"
      class="liquid-glass-stage pointer-events-none absolute inset-x-0 top-0 h-[360px] opacity-85"
    >
      <div class="absolute top-12 left-1/4 size-44 rounded-full bg-primary/15 blur-3xl" />
      <div class="absolute top-20 right-1/4 size-40 rounded-full bg-sky-400/15 blur-3xl" />
    </div>

    <!-- Top bar with brand -->
    <header
      class="sticky top-0 z-20 bg-background/70 backdrop-blur-xl"
    >
      <div
        class="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6"
      >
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
        <div class="flex shrink-0 items-center gap-2 sm:gap-3">
          <NuxtLink
            :to="localePath('/auth/login')"
            class="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            {{ t('auth.signUp.loginPrompt') }}
          </NuxtLink>
          <LanguageTriggerIcon />
          <ColorModeIcon />
        </div>
      </div>
    </header>

    <!-- 主体注册卡片区域：品牌头图 + 分段式注册表单 + 登录入口 -->
    <div class="relative z-10 mx-auto w-full max-w-2xl px-3 py-8 sm:px-4 sm:py-10 md:py-16">
      <div class="mb-8 flex flex-col items-center gap-2.5 text-center">
        <div class="relative mb-1 inline-flex">
          <LiquidGlassCard :blur="8" :tint="0.78" class="flex size-16 items-center justify-center rounded-[20px]">
            <div class="flex size-10 items-center justify-center rounded-2xl bg-[var(--primary-soft)] text-primary">
              <Cat class="size-5" />
            </div>
          </LiquidGlassCard>
          <LiquidGlassBadge label="Neko" class="pointer-events-none absolute -top-2 -right-7 z-10" />
        </div>
        <h1 class="text-3xl font-semibold tracking-tight">
          {{ t('auth.signUp.signUpPrompt') }}
        </h1>
        <p class="text-balance text-sm text-muted-foreground">
          {{ t('auth.signUp.signUpPromptDescription') }}
        </p>
      </div>

      <div
        class="bento-card overflow-hidden p-6 sm:p-8"
      >
        <div>
          <form class="grid gap-6" @submit="onSubmit">
            <!-- Section: Account -->
            <section class="grid gap-4">
              <div class="flex items-start gap-3">
                <span
                  class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-sky-500/10 text-sky-600 dark:text-sky-400"
                >
                  <Mail class="h-4 w-4" />
                </span>
                <div class="min-w-0 grid gap-0.5">
                  <h3 class="text-sm font-semibold tracking-tight">
                    {{ t('auth.signUp.email') }}
                  </h3>
                  <p class="text-[11px] text-muted-foreground">
                    {{ t('auth.signUp.emailPlaceholder') }}
                  </p>
                </div>
              </div>

              <FormField
                v-slot="{ componentField }"
                name="email"
              >
                <FormItem>
                  <FormLabel class="sr-only">
                    {{ t('auth.signUp.email') }}
                  </FormLabel>
                  <FormControl>
                    <Input
                      id="email"
                      type="email"
                      autocomplete="email"
                      :disabled="isLoading"
                      :placeholder="t('auth.signUp.emailPlaceholder')"
                      class="h-11 rounded-[14px] border-0 bg-secondary shadow-none dark:bg-secondary"
                      v-bind="componentField"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              </FormField>
            </section>

            <div class="h-px w-full bg-[var(--divider)]" />

            <!-- Section: Identity -->
            <section class="grid gap-4">
              <div class="flex items-start gap-3">
                <span
                  class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-violet-500/10 text-violet-600 dark:text-violet-400"
                >
                  <User class="h-4 w-4" />
                </span>
                <div class="min-w-0 grid gap-0.5">
                  <h3 class="text-sm font-semibold tracking-tight">
                    {{ t('auth.signUp.username') }} / {{ t('auth.signUp.displayName') }}
                  </h3>
                  <p class="text-[11px] text-muted-foreground">
                    {{ t('auth.signUp.usernamePlaceholder') }}
                  </p>
                </div>
              </div>

              <div class="grid gap-4 md:grid-cols-2">
                <FormField
                  v-slot="{ componentField }"
                  name="username"
                >
                  <FormItem>
                    <FormLabel>{{
                      t('auth.signUp.username')
                    }}</FormLabel>
                    <FormControl>
                      <Input
                        id="username"
                        type="text"
                        :disabled="isLoading"
                        :placeholder="
                          t('auth.signUp.usernamePlaceholder')
                        "
                        class="h-11 rounded-[14px] border-0 bg-secondary shadow-none dark:bg-secondary"
                        v-bind="componentField"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                </FormField>

                <FormField
                  v-slot="{ componentField }"
                  name="displayName"
                >
                  <FormItem>
                    <FormLabel>{{
                      t('auth.signUp.displayName')
                    }}</FormLabel>
                    <FormControl>
                      <Input
                        id="displayName"
                        type="text"
                        :disabled="isLoading"
                        :placeholder="
                          t('auth.signUp.displayNamePlaceholder')
                        "
                        class="h-11 rounded-[14px] border-0 bg-secondary shadow-none dark:bg-secondary"
                        v-bind="componentField"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                </FormField>

                <FormField
                  v-slot="{ componentField }"
                  name="phone"
                >
                  <FormItem>
                    <FormLabel>{{
                      t('auth.signUp.phone')
                    }}</FormLabel>
                    <FormControl>
                      <Input
                        id="phone"
                        type="tel"
                        autocomplete="tel"
                        :disabled="isLoading"
                        :placeholder="
                          t('auth.signUp.phonePlaceholder')
                        "
                        class="h-11 rounded-[14px] border-0 bg-secondary shadow-none dark:bg-secondary"
                        v-bind="componentField"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                </FormField>

                <FormField
                  v-slot="{ componentField, value }"
                  name="birthDate"
                >
                  <FormItem class="flex flex-col">
                    <FormLabel>{{
                      t('auth.signUp.birthDate')
                    }}</FormLabel>
                    <Popover>
                      <PopoverTrigger as-child>
                        <FormControl>
                          <Button
                            variant="secondary"
                            :class="
                              cn(
                                'h-11 w-full justify-start rounded-[14px] border-0 bg-secondary font-normal hover:bg-accent dark:bg-secondary dark:hover:bg-accent',
                                !value &&
                                  'text-muted-foreground'
                              )
                            "
                          >
                            <CalendarIcon
                              class="mr-2 h-4 w-4"
                            />
                            {{
                              value
                                ? df.format(
                                    value.toDate(
                                      getLocalTimeZone()
                                    )
                                  )
                                : t(
                                    'auth.signUp.birthDatePlaceholder'
                                  )
                            }}
                          </Button>
                        </FormControl>
                      </PopoverTrigger>
                      <PopoverContent class="w-auto p-0">
                        <BirthdayCalendar
                          v-bind="componentField"
                        />
                      </PopoverContent>
                    </Popover>
                    <FormMessage />
                  </FormItem>
                </FormField>
              </div>

              <FormField
                v-slot="{ componentField }"
                name="location"
              >
                <FormItem>
                  <FormLabel>{{
                    t('auth.signUp.location')
                  }}</FormLabel>
                  <FormControl>
                    <Input
                      id="location"
                      type="text"
                      :disabled="isLoading"
                      :placeholder="
                        t('auth.signUp.locationPlaceholder')
                      "
                      class="h-11 rounded-[14px] border-0 bg-secondary shadow-none dark:bg-secondary"
                      v-bind="componentField"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              </FormField>

              <FormField v-slot="{ componentField }" name="bio">
                <FormItem>
                  <FormLabel>{{
                    t('auth.signUp.bio')
                  }}</FormLabel>
                  <FormControl>
                    <Textarea
                      id="bio"
                      :disabled="isLoading"
                      :placeholder="
                        t('auth.signUp.bioPlaceholder')
                      "
                      class="min-h-20 resize-none rounded-[14px] border-0 bg-secondary shadow-none dark:bg-secondary"
                      v-bind="componentField"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              </FormField>
            </section>

            <div class="h-px w-full bg-[var(--divider)]" />

            <!-- Section: Security -->
            <section class="grid gap-4">
              <div class="flex items-start gap-3">
                <span
                  class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                >
                  <Lock class="h-4 w-4" />
                </span>
                <div class="min-w-0 grid gap-0.5">
                  <h3 class="text-sm font-semibold tracking-tight">
                    {{ t('auth.signUp.password') }}
                  </h3>
                  <p class="text-[11px] text-muted-foreground">
                    {{ t('auth.signUp.passwordPlaceholder') }}
                  </p>
                </div>
              </div>

              <div class="grid gap-4 md:grid-cols-2">
                <FormField
                  v-slot="{ componentField }"
                  name="password"
                >
                  <FormItem>
                    <FormLabel>{{
                      t('auth.signUp.password')
                    }}</FormLabel>
                    <FormControl>
                      <div class="relative">
                        <Input
                          id="password"
                          :type="showPassword ? 'text' : 'password'"
                          autocomplete="new-password"
                          :disabled="isLoading"
                          :placeholder="
                            t('auth.signUp.passwordPlaceholder')
                          "
                          class="h-11 rounded-[14px] border-0 bg-secondary pr-10 shadow-none dark:bg-secondary"
                          v-bind="componentField"
                        />
                        <button
                          type="button"
                          :aria-label="t('common.togglePasswordVisibility')"
                          :aria-pressed="showPassword"
                          class="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          @click="showPassword = !showPassword"
                        >
                          <component
                            :is="showPassword ? EyeOff : Eye"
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
                      t('auth.signUp.confirmPassword')
                    }}</FormLabel>
                    <FormControl>
                      <div class="relative">
                        <Input
                          id="confirmPassword"
                          :type="showConfirmPassword ? 'text' : 'password'"
                          autocomplete="new-password"
                          :disabled="isLoading"
                          :placeholder="
                            t(
                              'auth.signUp.confirmPasswordPlaceholder'
                            )
                          "
                          class="h-11 rounded-[14px] border-0 bg-secondary pr-10 shadow-none dark:bg-secondary"
                          v-bind="componentField"
                        />
                        <button
                          type="button"
                          :aria-label="t('common.togglePasswordVisibility')"
                          :aria-pressed="showConfirmPassword"
                          class="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          @click="showConfirmPassword = !showConfirmPassword"
                        >
                          <component
                            :is="showConfirmPassword ? EyeOff : Eye"
                            class="h-4 w-4"
                          />
                        </button>
                      </div>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                </FormField>
              </div>
            </section>

            <div class="h-px w-full bg-[var(--divider)]" />

            <!-- Section: Verification -->
            <section class="grid gap-4">
              <div class="flex items-start gap-3">
                <span
                  class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400"
                >
                  <ShieldCheck class="h-4 w-4" />
                </span>
                <div class="min-w-0 grid gap-0.5">
                  <h3 class="text-sm font-semibold tracking-tight">
                    {{ t('auth.signUp.captcha') }}
                  </h3>
                  <p class="text-[11px] text-muted-foreground">
                    {{ t('auth.signUp.captchaSentDescription') }}
                  </p>
                </div>
              </div>

              <FormField
                v-slot="{ componentField }"
                name="captcha"
              >
                <FormItem>
                  <FormLabel class="sr-only">{{
                    t('auth.signUp.captcha')
                  }}</FormLabel>
                  <div
                    class="grid w-full min-w-0 gap-3 sm:flex sm:items-center"
                  >
                    <FormControl>
                      <PinInput
                        class="justify-center sm:flex-1 sm:justify-start"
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
                      variant="secondary"
                      @click="handleSendCaptcha"
                      :disabled="isOtpRequestBusy || isCaptchaSending || isLoading"
                      :loading="isOtpRequestBusy"
                      :loading-label="t('auth.signUp.sendCaptcha')"
                      class="h-11 w-full rounded-full tabular-nums sm:w-auto sm:min-w-[8.75rem]"
                    >
                      <span v-if="isCaptchaSending" class="tabular-nums">
                        {{
                          t('auth.signUp.captchaSecondsLeft', {
                            count: countdown
                          })
                        }}
                      </span>
                      <span v-else>
                        {{ t('auth.signUp.sendCaptcha') }}
                      </span>
                    </AppButton>
                  </div>
                  <p v-if="otpError" role="alert" class="mt-1.5 text-xs font-medium text-destructive">
                    {{ otpError }}
                  </p>
                  <FormMessage />
                </FormItem>
              </FormField>
            </section>

            <div class="h-px w-full bg-[var(--divider)]" />

            <!-- Terms -->
            <FormField name="agreeToTerms">
              <FormItem
                class="bento-tile flex flex-row items-start gap-3 p-4"
              >
                <FormControl>
                  <Checkbox
                    v-model="agreeToTermsValue"
                    class="mt-0.5"
                  />
                </FormControl>
                <div class="grid gap-1.5 leading-none">
                  <FormLabel
                    class="cursor-pointer text-sm font-medium leading-relaxed peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
                  >
                    {{ t('auth.signUp.agreeToTerms') }}
                    <NuxtLink
                      :to="localePath('/auth/terms')"
                      class="text-primary underline-offset-4 hover:underline"
                    >
                      {{ t('auth.signUp.termsLink') }}
                    </NuxtLink>
                  </FormLabel>
                  <FormMessage />
                </div>
              </FormItem>
            </FormField>

            <AppButton
              type="submit"
              class="h-11 w-full rounded-full font-semibold"
              :loading="isLoading"
              :loading-label="t('auth.signUp.signUpButton')"
            >
              {{ t('auth.signUp.signUpButton') }}
            </AppButton>
          </form>
        </div>
      </div>

      <p class="mt-6 text-center text-sm text-muted-foreground">
        {{ t('auth.signUp.haveAccount') }}
        <NuxtLink
          :to="localePath('/auth/login')"
          class="font-medium text-foreground underline-offset-4 hover:underline"
        >
          {{ t('auth.signUp.loginPrompt') }}
        </NuxtLink>
      </p>
    </div>
  </div>
</template>
