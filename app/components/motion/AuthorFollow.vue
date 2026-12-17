<!--
  作者快捷关注/已关注切换按钮（AuthorFollow）：
  - 基于 Nuxt `useState` 在同一页面所有帖子卡片之间共享 `${viewerId}:${authorId}` 关注态与并发锁，实现跨卡片即时联动与乐观更新。
  - 结合 `authQueueFor` 的 `revision` 与 `isIdentityChanging` 防护账号切换竞态；失败时仅在身份未变更时回滚本地关系并提示错误。
  - 利用 `useElementSize` 分别量测“关注”与“已关注”文案宽度，让按钮容器在状态切换时平滑过渡宽度。
-->
<script setup lang="ts">
import { useElementSize } from '@vueuse/core';
import { Check } from 'lucide-vue-next';
import { v2FollowUser, v2UnfollowUser } from '@/services/users';
import { authQueueFor } from '@/services/auth-request-queue';
import { toast } from 'vue-sonner';

const props = defineProps<{ authorId: number; relation?: string }>();
const { t } = useAppLocale();
const viewer = usePreferenceStore();
const auth = authQueueFor(useNuxtApp());
// 按“当前登录用户:目标作者”隔离共享状态，避免切换账号后串用他人的关注关系缓存
const key = computed(() => `${viewer.preferences.user.id}:${props.authorId}`);
const updates = useState<Record<string, string>>('post-follow-relations', () => ({}));
const pending = useState<Record<string, boolean>>('post-follow-pending', () => ({}));
// 上游列表刷新带来最新 relation 且本地无在途请求时，清理乐观覆盖以服务端数据为准
watch(() => props.relation, value => {
  if (value && !pending.value[key.value]) delete updates.value[key.value];
});
const relation = computed(() => updates.value[key.value] ?? props.relation);
const following = computed(() => ['following', 'mutual_follow'].includes(relation.value ?? ''));
// 仅对已登录且非本人、非拉黑/被拉黑关系开放快捷关注按钮
const allowed = computed(() => viewer.isLoggedIn && viewer.preferences.user.id !== props.authorId &&
  !!relation.value && !['self', 'blocked_by', 'blocking'].includes(relation.value));
/** 乐观切换关注状态并提交服务端；通过 `auth.revision` 防止身份切换期间的过期响应污染新会话。 */
async function toggle() {
  const who = key.value, previous = relation.value, revision = auth.revision;
  if (!allowed.value || !previous || pending.value[who] || auth.isIdentityChanging) return;
  const remove = following.value;
  updates.value[who] = remove ? 'none' : 'following';
  pending.value[who] = true;
  try {
    const result = await (remove ? v2UnfollowUser(props.authorId) : v2FollowUser(props.authorId));
    if (revision === auth.revision) updates.value[who] = result.relationship;
  } catch {
    if (revision === auth.revision) {
      updates.value[who] = previous;
      toast.error(t('account.follow.failed'));
    }
  } finally {
    delete pending.value[who];
    // 请求期间若发生账号切换，清理旧 revision 留下的乐观标记
    if (revision !== auth.revision) delete updates.value[who];
  }
}
// 始终挂载双文案用于测量真实渲染宽度，使外层容器可按像素平滑过渡宽度
const offLabel = ref<HTMLElement>();
const onLabel = ref<HTMLElement>();
const off = useElementSize(offLabel), on = useElementSize(onLabel);
const width = computed(() => (following.value ? on.width.value : off.width.value) || undefined);
</script>

<template>
  <button v-if="allowed" type="button" class="w3-follow relative inline-flex items-center rounded-full bg-secondary px-3 py-1 text-xs font-medium"
    :aria-label="t(following ? 'discover.following' : 'discover.follow')" :aria-pressed="following" :disabled="pending[key]" @click.stop="toggle">
    <span :style="{ width: width && width + 'px' }" class="w3-follow-width relative inline-flex items-center">
      <span ref="offLabel" aria-hidden="true" class="w-max whitespace-nowrap" :class="{ 'absolute invisible': following }">{{ t('discover.follow') }}</span>
      <span ref="onLabel" aria-hidden="true" class="inline-flex w-max items-center gap-1 whitespace-nowrap" :class="{ 'absolute invisible': !following }">
        <Check class="size-3" />{{ t('discover.following') }}
      </span>
    </span>
  </button>
</template>
