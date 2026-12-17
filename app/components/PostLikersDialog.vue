<!--
  帖子点赞用户列表弹窗组件：点击触发器后按页拉取指定帖子的点赞用户并支持跳转个人主页。
  内部通过 AbortController 与 authQueueFor 身份版本校验防止翻页竞态与切换账号后的脏数据展示。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { v2ListPostLikers } from '@/api/v2/posts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { authQueueFor } from '@/services/auth-request-queue';
import type { V2PublicUser } from '@/types/v2';

const props = defineProps<{ postId: number }>();
const { t } = useAppLocale();
const localePath = useLocalePath();
const app = useNuxtApp();
// 订阅全局认证请求队列，在账号登出或切换身份时立即关闭并清空列表
const auth = authQueueFor(app);
const open = ref(false);
const users = shallowRef<V2PublicUser[]>([]);
const page = ref(1);
const next = ref(false);
const loading = ref(false);
const failed = ref(false);
let current: AbortController | undefined;
let unsubscribe: (() => void) | undefined;

/** 中止当前拉取请求并清空点赞用户缓存及错误标记。 */
function clear() {
  current?.abort();
  current = undefined;
  users.value = [];
  next.value = false;
  loading.value = false;
  failed.value = false;
}

/** 按目标页码拉取点赞用户列表，并在响应返回后核验请求、弹窗、身份版本与帖子 ID 未变更。 */
async function load(target: number) {
  if (!open.value || loading.value || auth.isIdentityChanging) return;
  clear();
  const request = new AbortController();
  const revision = auth.revision;
  const postId = props.postId;
  // 校验异步响应是否仍属于当前最新请求与同一登录态/帖子
  const valid = () => current === request && open.value && revision === auth.revision && postId === props.postId;
  current = request;
  page.value = target;
  loading.value = true;
  try {
    const result = await app.runWithContext(() => v2ListPostLikers(postId, target, request.signal));
    if (!valid()) return;
    users.value = result.items;
    next.value = result.meta?.has_next === true;
  } catch {
    if (valid()) failed.value = true;
  } finally {
    if (valid()) loading.value = false;
  }
}

// 同步监听弹窗开关：打开即拉取首页，关闭即中止在途请求并释放列表
watch(open, value => {
  if (value) void load(1);
  else clear();
}, { flush: 'sync' });
onMounted(() => {
  // 身份状态变化时强制收起弹窗并清空数据，避免跨账号残留
  unsubscribe = auth.subscribe(() => { open.value = false; clear(); });
});
onBeforeUnmount(() => { unsubscribe?.(); clear(); });
</script>

<template>
  <Dialog v-model:open="open">
    <DialogTrigger as-child>
      <slot name="trigger">
        <Button variant="ghost" size="sm">{{ t('post.likers.title') }}</Button>
      </slot>
    </DialogTrigger>
    <DialogContent class="max-h-[80vh] overflow-y-auto" :aria-describedby="undefined">
      <DialogHeader><DialogTitle>{{ t('post.likers.title') }}</DialogTitle></DialogHeader>
      <p v-if="loading" role="status">{{ t('post.likers.loading') }}</p>
      <p v-else-if="failed" role="status">{{ t('post.likers.failed') }}</p>
      <p v-else-if="!users.length">{{ t('post.likers.empty') }}</p>
      <ul v-else class="divide-y">
        <li v-for="user in users" :key="user.user_id">
          <NuxtLink class="block break-all py-2 hover:underline" :to="localePath(`/user/${user.user_id}/profile`)" @click="open = false">
            {{ user.display_name || user.username }} <span class="text-muted-foreground">@{{ user.username }}</span>
          </NuxtLink>
        </li>
      </ul>
      <!-- 分页与失败重试控制栏 -->
      <div v-if="!loading" class="flex flex-wrap gap-2">
        <Button v-if="failed" variant="outline" @click="load(page)">{{ t('post.likers.retry') }}</Button>
        <Button v-if="page > 1" variant="outline" @click="load(page - 1)">{{ t('post.likers.previous') }}</Button>
        <Button v-if="next" variant="outline" @click="load(page + 1)">{{ t('post.likers.next') }}</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
