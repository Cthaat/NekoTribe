<!--
  安全中心绑定邮箱修改表单组件：支持向新邮箱发送 6 位 OTP 验证码、限流冷却恢复及提交换绑。
  通过 otpRequestVersion、verificationAccount 与 authRevision 三重校验确保验证码与目标邮箱/当前登录态严格匹配，
  换绑成功后主动注销当前会话并回调父组件 onSessionCleared（或延迟跳转登录页）强制重新认证。
-->
<script setup lang="ts">
import { toTypedSchema } from '@vee-validate/zod';
import { useForm } from 'vee-validate';
import { ref, watch, onUnmounted } from 'vue';
import { otpRetryDelay } from '~/utils/otpRetryAfter';
import * as z from 'zod/v3';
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
  v2ChangeEmail,
  v2CreateOtp,
} from '@/services';
import { usePreferenceStore } from '~/stores/user';

const preferenceStore = usePreferenceStore();
// onSessionCleared 由父容器 SecurityPage 注入，用于在换绑注销会话后接管路由跳转
const props = defineProps<{onSessionCleared?: (result: {revision: number; ok: boolean}) => void}>();
const ownerRevision = preferenceStore.authRevision();
const { t } = useAppLocale();
const localePath = useLocalePath();

// OTP 验证码输入及绑定上下文（verificationId 必须与发送时的目标邮箱和 authRevision 一致）
const value = ref<string[]>([]);
const verificationId = ref('');
const verificationAccount = ref('');
const verificationAuthRevision = ref<number | null>(null);
// 单调递增的 OTP 请求版本号，用于作废过期的异步请求和倒计时回调
let otpRequestVersion = 0;
let otpDisposed = false;

const isCaptchaSending = ref(false);
const isOtpRequestBusy = ref(false);
const countdown = ref(60);
const otpError = ref('');
// 递增驱动 PinInputGroup 触发错误抖动动效
const otpShakeKey = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;
const isLoading = ref(false);

// 包装 toast.error：除纯邮箱格式校验错误外，同步把错误信息写入内联 otpError 并触发输入框抖动反馈
const toast = Object.assign(
  (...args: Parameters<typeof rawToast>) => rawToast(...args),
  {
    success: (...args: Parameters<typeof rawToast.success>) => rawToast.success(...args),
    error: (title: string, opts?: { description?: string }) => {
      if (title !== t('account.security.securityPage.email.emailInvalid')) {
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

/** 点击发送验证码按钮的外层包装，管理按钮加载态并清空旧错误提示。 */
const handleSendCaptcha = async () => {
  otpError.value = '';
  isOtpRequestBusy.value = true;
  try {
    await sendCaptcha();
  } finally {
    isOtpRequestBusy.value = false;
  }
};

/** 作废当前 OTP 上下文、清空已输入验证码并停止冷却定时器。 */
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

/** 核验异步回调是否仍对应当前存活组件、同一登录版本、最新 OTP 版本及当前表单内的新邮箱。 */
function isOtpCurrent(version: number, account: string, authRevision: number): boolean {
  return !otpDisposed && preferenceStore.isAuthCurrent(ownerRevision) && version === otpRequestVersion &&
    form.values.email?.trim() === account && preferenceStore.isAuthCurrent(authRevision);
}

/** 基于绝对截止时间戳启动重发倒计时，防止浏览器后台节流造成倒计时漂移。 */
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
 * 向目标新邮箱发送换绑 OTP：
 * 发送前先快照旧 verificationId，若触发后端限流（Retry-After）则恢复仍有效的旧验证上下文并按限流时长冷却。
 */
async function sendCaptcha(): Promise<void> {
  if (isCaptchaSending.value || isLoading.value || otpDisposed || !preferenceStore.isAuthCurrent(ownerRevision)) return;
  const account = form.values.email?.trim();
  if (!account) return;
  if (!z.string().email().safeParse(account).success) {
    toast.error(t('account.security.securityPage.email.emailInvalid'));
    return;
  }
  // 暂存上一轮未过期的验证码凭据，便于 429 限流时无损恢复
  const previous = { id: verificationId.value, account: verificationAccount.value, code: [...value.value], revision: verificationAuthRevision.value };
  resetVerification();
  const version = otpRequestVersion, authRevision = preferenceStore.authRevision();
  isCaptchaSending.value = true;
  countdown.value = 60;

  try {
    const response = await v2CreateOtp({
      account,
      type: 'change_email',
      channel: 'email'
    });
    if (!isOtpCurrent(version, account, authRevision)) return;
    // 防御性检查：确保后端回传的邮箱与目标一致且 verificationId 非空
    if (response.account !== account || !response.verificationId?.trim()) {
      throw new Error(t('account.security.securityPage.email.captchaSendError'));
    }
    verificationId.value = response.verificationId;
    verificationAccount.value = account;
    verificationAuthRevision.value = authRevision;

    toast.success(
      t('account.security.securityPage.email.captchaSent'),
      {
        description: t(
          'account.security.securityPage.email.captchaSentDescription'
        )
      }
    );

    beginOtpCooldown(60, version, account, authRevision);
  } catch (error) {
    if (!isOtpCurrent(version, account, authRevision)) return;
    // 若错误携带 Retry-After 冷却秒数，则在同账号同邮箱下恢复旧验证码并进入服务端指定冷却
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
        : t('account.security.securityPage.email.unknownError');
    toast.error(
      t('account.security.securityPage.email.captchaSendError'),
      { description: message }
    );
  } finally {
    if (version === otpRequestVersion && !timer) isCaptchaSending.value = false;
  }
}

const emailChangeFormSchema = z.object({
  email: z
    .string()
    .trim()
    .email(
      t('account.security.securityPage.email.emailInvalid')
    ),
  captcha: z.string()
});
type EmailChangeFormValues = z.infer<typeof emailChangeFormSchema>;

const form = useForm<EmailChangeFormValues>({
  validationSchema: toTypedSchema(emailChangeFormSchema),
  initialValues: {
    email: '',
    captcha: ''
  }
});
const { handleSubmit } = form;
// 同步监听目标邮箱输入与当前账号邮箱变化，一旦改动立即作废旧 OTP，防止错配提交
watch(() => form.values.email?.trim(), resetVerification, { flush: 'sync' });
watch(() => preferenceStore.preferences.user.email, resetVerification, { flush: 'sync' });
onUnmounted(() => { otpDisposed = true; resetVerification(); form.resetForm({values: {email: '', captcha: ''}}); });

/** 提交更换邮箱请求：换绑成功后在 finally 中注销当前会话并交由父级或兜底逻辑跳转登录页。 */
const onSubmit = handleSubmit(
  async (values: EmailChangeFormValues): Promise<void> => {
    if (isLoading.value || otpDisposed || !preferenceStore.isAuthCurrent(ownerRevision)) return;
    const authRevision = preferenceStore.authRevision();
    const otpVersion = otpRequestVersion, account = values.email.trim();
    isLoading.value = true;
    let mutationSucceeded = false;
    try {
      // 提交前再次确认已获取验证码且与目标邮箱、当前登录版本完全一致
      if (!isOtpCurrent(otpVersion, account, authRevision) || !verificationId.value ||
          verificationAccount.value !== account || verificationAuthRevision.value !== authRevision) {
        throw new Error(
          t(
            'account.security.securityPage.email.captchaSendError'
          )
        );
      }
      await v2ChangeEmail({
        newEmail: account,
        verificationId: verificationId.value,
        code: value.value.join('')
      });
      mutationSucceeded = true;
      if (!isOtpCurrent(otpVersion, account, authRevision)) return;
      toast.success(
        t(
          'account.security.securityPage.email.emailChangeSuccess'
        ),
        {
          description: t(
            'account.security.securityPage.email.emailChangeSuccessDescription'
          )
        }
      );
    } catch (error) {
      if (!isOtpCurrent(otpVersion, account, authRevision)) return;
      const message =
        error instanceof Error
          ? error.message
          : t(
              'account.security.securityPage.email.unknownError'
            );
      toast.error(
        t(
          'account.security.securityPage.email.emailChangeError'
        ),
        { description: message }
      );
    } finally {
      try {
        // 仅当邮箱实际变更成功且上下文未过期时，执行登出使旧凭证失效
        if (!mutationSucceeded || !isOtpCurrent(otpVersion, account, authRevision)) return;
        const finish = props.onSessionCleared;
        const result = await preferenceStore.logoutCurrentSession(authRevision);
        // 优先通知父容器统一处理会话清理后的页面跳转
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
          t('account.security.securityPage.email.logoutError')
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
    <FormField v-slot="{ componentField }" name="email">
      <FormItem class="grid gap-2">
        <FormLabel class="text-xs font-medium">
          {{
            t(
              'account.security.securityPage.email.emailLabel'
            )
          }}
        </FormLabel>
        <FormControl>
          <Input
            type="email"
            autocomplete="email"
            :placeholder="
              t(
                'account.security.securityPage.email.emailPlaceholder'
              )
            "
            v-bind="componentField"
            class="h-9 shadow-xs"
          />
        </FormControl>
        <FormDescription class="text-[11px] text-muted-foreground">
          {{
            t(
              'account.security.securityPage.email.emailDescription'
            )
          }}
        </FormDescription>
        <FormMessage class="text-[11px]" />
      </FormItem>
    </FormField>

    <!-- 6 位邮箱验证码输入与重发冷却控制 -->
    <FormField name="captcha">
      <FormItem class="grid gap-2">
        <FormLabel class="text-xs font-medium">
          {{
            t(
              'account.security.securityPage.email.captchaLabel'
            )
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
            :loading-label="t('account.security.securityPage.email.sendCaptcha')"
            class="h-9 w-full rounded-md tabular-nums shadow-xs sm:w-36"
            @click="handleSendCaptcha"
          >
            <span v-if="isCaptchaSending" class="tabular-nums">
              {{
                countdown +
                t(
                  'account.security.securityPage.email.secondsLeft'
                )
              }}
            </span>
            <span v-else>
              {{
                t(
                  'account.security.securityPage.email.sendCaptcha'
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
            'account.security.securityPage.email.updateButton'
          )
        "
        class="h-9 w-full rounded-md shadow-xs sm:w-fit"
      >
        {{
          t('account.security.securityPage.email.updateButton')
        }}
      </AppButton>
    </div>
  </form>
</template>
