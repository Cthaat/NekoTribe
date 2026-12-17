<!--
  用户自定义 AI 服务商配置页面（/account/ai-provider）。
  支持选择预设端点、填写模型与 API Key、开关启用状态、执行连通性测试及移除配置。
  使用单飞 AbortController 与鉴权队列 revision 保护异步操作，防止并发覆盖或跨账号串写。
-->
<script setup lang="ts">
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { authQueueFor } from '@/services/auth-request-queue';
import { getUserProvider, putUserProvider, removeUserProvider, validProviderKey, validProviderModel, verifyUserProvider } from '@/api/v2/ai-user-provider';
import type { UserProviderPreset, UserProviderView } from '@/api/v2/ai-user-provider';

const { t } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);
const view = ref<UserProviderView | null>(null);
const preset = ref<UserProviderPreset>('default');
const model = ref('');
const apiKey = ref('');
const enabled = ref(true);
// 当前正在执行的单飞操作类型，非空时禁用所有表单交互
const pending = ref<'loading'|'saving'|'testing'|'removing'|null>(null);
// 最近一次操作的反馈状态（409 冲突单独映射为 'changed'）
const state = ref<'saved'|'verified'|'removed'|'failed'|'changed' | null>(null);
const confirmRemove = ref(false);
// 在途请求的 AbortController，用于切号或卸载时主动取消
let request: AbortController | null = null;
let unsubscribe: (()=>void) | undefined;

const saved = computed(()=>view.value?.config);
const selectedUrl = computed(()=>view.value?.presets.find(item=>item.id===preset.value)?.base_url);
// 首次创建、切换服务商预设或服务端要求重新连接时，必须提供新的 API Key
const needsKey = computed(()=>!saved.value || saved.value.preset!==preset.value || saved.value.reconnect_required);
// 提交前置校验：预设 URL 存在、模型名合法，且在需要密钥或已输入密钥时满足格式规范
const canSave = computed(()=>!!selectedUrl.value && validProviderModel(model.value.trim()) &&
  (apiKey.value ? validProviderKey(apiKey.value) : !needsKey.value));

/** 将服务端返回的视图同步到表单；若已保存预设不再受支持则回退至 default */
function apply(next: UserProviderView) {
  view.value = next;
  preset.value = next.presets.some(item=>item.id===next.config?.preset) && next.config ? next.config.preset : 'default';
  model.value = next.config?.model ?? '';
  enabled.value = next.config?.enabled ?? true;
}

/**
 * 统一单飞异步执行器：
 * 阻止并发操作及切号期间发起请求，捕获鉴权 revision 并在请求返回后仅于上下文仍有效时应用状态更新。
 */
async function run(operation: NonNullable<typeof pending.value>, task: (signal:AbortSignal)=>Promise<()=>void>) {
  if (request || auth.isIdentityChanging) return;
  const current = new AbortController();
  const identity = auth.revision;
  request = current;
  pending.value = operation;
  state.value = null;
  function active() { return request===current && !current.signal.aborted && identity===auth.revision; }
  try {
    const update = await app.runWithContext(()=>task(current.signal));
    if (active()) update();
  } catch (error) {
    if (active()) {
      const status = (error as {statusCode?:number;status?:number} | null)?.statusCode ??
        (error as {status?:number} | null)?.status;
      // HTTP 409 表示服务端配置版本或密钥状态已变更，需要提示用户重新连接
      state.value = status === 409 ? 'changed' : 'failed';
    }
  } finally {
    if (request===current) {
      request = null;
      pending.value = null;
    }
  }
}
/** 拉取当前用户的 AI 服务商配置视图及可用预设清单 */
const load = () => run('loading',async signal=>{
  const next = await getUserProvider(signal);
  return () => apply(next);
});
/** 保存服务商配置；提交前立即清空明文 apiKey 输入框以减少敏感凭据内存滞留 */
function save() {
  if (!canSave.value || pending.value || auth.isIdentityChanging) return;
  const credential = apiKey.value;
  apiKey.value = '';
  // 仅当用户主动输入新密钥时携带 api_key，否则沿用服务端已加密存储的旧密钥
  const input = {preset:preset.value,model:model.value.trim(),enabled:enabled.value,
    ...(credential ? {api_key:credential} : {})};
  return run('saving',async signal=>{
    const next = await putUserProvider(input,signal);
    return ()=>{apply(next);state.value='saved';};
  });
}
/** 触发后端连通性探测，验证已保存服务商凭据与模型是否可用 */
const verify = () => run('testing',async signal=>{
  await verifyUserProvider(signal);
  return ()=>{state.value='verified';};
});
/** 移除自定义服务商配置并将本地视图回写为空配置状态 */
const remove = () => run('removing',async signal=>{
  await removeUserProvider(signal);
  return ()=>{
    if (view.value) apply({...view.value,config:null});
    apiKey.value = '';
    confirmRemove.value = false;
    state.value = 'removed';
  };
});
/** 中止在途请求并清空配置缓存及敏感输入框（用于切号与组件卸载） */
function clear() {
  request?.abort();
  request = null;
  pending.value = null;
  view.value = null;
  apiKey.value = '';
  model.value = '';
  state.value = null;
  confirmRemove.value = false;
}
// 切换预设端点时清空待提交密钥，防止将旧端点的密钥误提交至新端点
watch(preset,()=>{apiKey.value='';});
onMounted(()=>{
  // 订阅鉴权队列：身份变化时清场并在新身份稳定后自动重载配置
  unsubscribe = auth.subscribe(()=>{
    clear();
    if (!auth.isIdentityChanging) void load();
  });
  void load();
});
onBeforeUnmount(()=>{unsubscribe?.();clear();});
</script>

<template>
  <section class="mx-auto max-w-2xl space-y-5 p-4">
    <header class="space-y-1">
      <h1 class="text-xl font-semibold">{{ t('aiUserProvider.title') }}</h1>
      <p class="text-sm text-muted-foreground">{{ t('aiUserProvider.description') }}</p>
    </header>
    <!-- 初始加载或服务端未启用自定义服务商能力时的占位提示 -->
    <p v-if="pending === 'loading'" role="status" class="text-sm text-muted-foreground">{{ t('aiUserProvider.loading') }}</p>
    <p v-else-if="view && !view.setup_available" class="text-sm text-muted-foreground">{{ t('aiUserProvider.unavailable') }}</p>
    <!-- 服务商配置表单：支持端点选择、模型与密钥配置、连接测试及二次确认移除 -->
    <form v-if="view?.setup_available" class="grid gap-4 rounded-xl border p-4" @submit.prevent="save">
      <label class="grid gap-1.5 text-sm">
        {{ t('aiUserProvider.endpoint') }}
        <select v-model="preset" :disabled="!!pending" class="rounded-md border bg-background px-3 py-2">
          <option v-for="option in view.presets" :key="option.id" :value="option.id">
            {{ t(`aiUserProvider.preset.${option.id}`) }}
          </option>
        </select>
        <span v-if="selectedUrl" class="break-all text-xs text-muted-foreground">{{ selectedUrl }}</span>
      </label>
      <label class="grid gap-1.5 text-sm">
        {{ t('aiUserProvider.model') }}
        <Input v-model="model" :disabled="!!pending" maxlength="128" autocomplete="off" required />
      </label>
      <label class="grid gap-1.5 text-sm">
        {{ t('aiUserProvider.key') }}
        <Input v-model="apiKey" :disabled="!!pending" type="password" autocomplete="new-password" maxlength="512" />
        <span class="text-xs text-muted-foreground">{{ t(needsKey ? 'aiUserProvider.keyRequired' : 'aiUserProvider.keepKey') }}</span>
      </label>
      <label class="flex items-center gap-2 text-sm">
        <input v-model="enabled" type="checkbox" :disabled="!!pending">
        {{ t('aiUserProvider.enable') }}
      </label>
      <p v-if="saved?.reconnect_required" class="text-sm text-destructive">{{ t('aiUserProvider.changed') }}</p>
      <div class="flex flex-wrap gap-2">
        <Button type="submit" :disabled="!!pending || !canSave">{{ t('aiUserProvider.save') }}</Button>
        <Button v-if="saved" type="button" variant="outline" :disabled="!!pending || saved.reconnect_required" @click="verify">
          {{ t('aiUserProvider.test') }}
        </Button>
        <Button v-if="saved && !confirmRemove" type="button" variant="outline" :disabled="!!pending" @click="confirmRemove=true">
          {{ t('aiUserProvider.remove') }}
        </Button>
      </div>
      <div v-if="confirmRemove" class="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm">
        <span>{{ t('aiUserProvider.removePrompt') }}</span>
        <Button type="button" variant="destructive" size="sm" :disabled="!!pending" @click="remove">
          {{ t('aiUserProvider.remove') }}
        </Button>
        <Button type="button" variant="ghost" size="sm" @click="confirmRemove=false">{{ t('aiUserProvider.cancel') }}</Button>
      </div>
    </form>
    <!-- 操作状态反馈条及初始拉取失败后的重试入口 -->
    <p v-if="state" role="status" class="text-sm" :class="state==='failed'||state==='changed' ? 'text-destructive' : 'text-muted-foreground'">
      {{ t(`aiUserProvider.${state}`) }}
    </p>
    <Button v-if="state === 'failed' && !view" type="button" variant="outline" @click="load">{{ t('aiUserProvider.retry') }}</Button>
  </section>
</template>
