<!--
  群组邀请码预览与入群页（/groups/invite/:code）：
  解析路由中的邀请码并向后端请求群组与邀请人预览信息，展示附言后允许用户一键凭邀请码入群。
  通过 no-referrer / noindex 元标签保护邀请链接隐私，并结合请求序号与 authRevision 防止账号切换时的竞态污染。
-->
<script setup lang="ts">
import { Button } from '@/components/ui/button';
import { v2GetInvitePreview, v2JoinGroup } from '@/api/v2/groups';
import { normalizeGroupInviteCode } from '@/utils/group-invite';
import type { V2InviteCodeData } from '@/types/v2';
import { usePreferenceStore } from '@/stores/user';

const { t } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const session = usePreferenceStore();
const preview = shallowRef<V2InviteCodeData | null>(null);
const loading = ref(true);
const joining = ref(false);
const error = ref('');
const status = ref('');
// 请求序号与组件卸载标志，配合 session.isAuthCurrent 拦截过期或跨账号回调
let request = 0;
let destroyed = false;
// 规范化路由中的邀请码参数，非法格式将归一化为空字符串
const code = computed(() => normalizeGroupInviteCode(route.params.code));

// 禁止携带 Referer 与搜索引擎索引，避免私密群组邀请码外泄
useHead({
  title: () => t('groups.invitePreview.title'),
  meta: [{ name: 'referrer', content: 'no-referrer' }, { name: 'robots', content: 'noindex' }]
});

// 判断指定异步上下文是否仍有效（未卸载、为最新请求序号且用户认证修订号未变）
function isCurrent(revision: number, sequence: number) {
  return !destroyed && sequence === request && session.isAuthCurrent(revision);
}

// 加载邀请码预览数据；若邀请码无效、后端返回 is_valid=false 或 group_id 非正安全整数则标记无效错误
async function load() {
  const sequence = ++request;
  const revision = session.authRevision();
  preview.value = null;
  status.value = '';
  error.value = '';
  joining.value = false;
  loading.value = true;
  if (!code.value) {
    loading.value = false;
    error.value = t('groups.invitePreview.invalid');
    return;
  }
  try {
    const result = await v2GetInvitePreview(code.value);
    if (!isCurrent(revision, sequence)) return;
    if (!result.is_valid || !Number.isSafeInteger(result.group?.group_id) || result.group.group_id < 1) {
      error.value = t('groups.invitePreview.invalid');
      return;
    }
    preview.value = result;
    // 回填用户在该群组的现有成员状态（如已加入、待审核或被封禁），有值时隐藏加入按钮
    status.value = result.group.membership.status ?? '';
  } catch (cause) {
    if (isCurrent(revision, sequence)) {
      error.value = cause instanceof Error ? cause.message : t('groups.invitePreview.invalid');
    }
  } finally {
    if (isCurrent(revision, sequence)) loading.value = false;
  }
}

// 凭当前邀请码加入目标群组，成功后将返回的成员状态写入 status 以更新提示文案与底部导航目标
async function join() {
  const invite = preview.value;
  const inviteCode = code.value;
  if (!invite || !inviteCode || status.value || joining.value) return;
  const sequence = request;
  const revision = session.authRevision();
  joining.value = true;
  error.value = '';
  try {
    const result = await v2JoinGroup(invite.group.group_id, { invite_code: inviteCode });
    if (isCurrent(revision, sequence)) status.value = result.status;
  } catch (cause) {
    if (isCurrent(revision, sequence)) {
      error.value = cause instanceof Error ? cause.message : t('groups.invitePreview.invalid');
    }
  } finally {
    if (isCurrent(revision, sequence)) joining.value = false;
  }
}

// 仅在客户端监听邀请码与当前登录用户变化并加载预览，卸载时置位 destroyed 阻止后续状态回写
if (import.meta.client) watch([code, () => session.preferences.user.id], () => void load(), { immediate: true });
onBeforeUnmount(() => { destroyed = true; });
</script>

<template>
  <section class="mx-auto max-w-xl rounded-xl border bg-card p-5 sm:p-7" :aria-busy="loading || joining">
    <h1 class="text-xl font-semibold">{{ t('groups.invitePreview.title') }}</h1>
    <p v-if="loading" class="mt-3 text-sm text-muted-foreground" role="status">
      {{ t('groups.invitePreview.loading') }}
    </p>
    <!-- 邀请预览主体：展示群组信息、邀请人附言以及成员状态/入群按钮 -->
    <div v-if="preview" class="mt-4 space-y-3">
      <h2 class="break-words text-lg font-semibold">{{ preview.group.name }}</h2>
      <p v-if="preview.group.description" class="whitespace-pre-line break-words text-sm text-muted-foreground">
        {{ preview.group.description }}
      </p>
      <p class="text-sm">
        {{ t('groups.invitePreview.from', { name: preview.inviter.display_name || preview.inviter.username }) }}
      </p>
      <blockquote v-if="preview.message" class="break-words border-s pl-3 text-sm">
        {{ preview.message }}
      </blockquote>
      <p v-if="status" role="status" class="text-sm">
        {{ t(status === 'pending' ? 'groups.invitePreview.pending' : status === 'banned' ? 'groups.invitePreview.unavailable' : 'groups.invitePreview.joined') }}
      </p>
      <Button v-else type="button" :disabled="joining" @click="join">
        {{ t('groups.invitePreview.join') }}
      </Button>
    </div>
    <p v-if="error" class="mt-4 break-words text-sm text-destructive" role="alert">{{ error }}</p>
    <!-- 底部辅助操作：加载失败重试与按当前状态动态跳转我的群组/发现页 -->
    <div class="mt-5 flex flex-wrap gap-3">
      <Button v-if="error && !preview && code && !loading" type="button" variant="outline" @click="load">
        {{ t('groups.invitePreview.retry') }}
      </Button>
      <NuxtLink :to="localePath(status === 'active' || status === 'muted' ? '/groups/my' : '/groups/discover')" class="self-center text-sm text-primary underline underline-offset-4">
        {{ t(status === 'active' || status === 'muted' ? 'groups.tabs.my' : 'groups.tabs.discover') }}
      </NuxtLink>
    </div>
  </section>
</template>
