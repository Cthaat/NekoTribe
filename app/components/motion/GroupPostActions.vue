<!--
  群组帖子辅助操作栏（GroupPostActions）：
  - 本地书签：按 `(actor, groupId, postId)` 将收藏状态持久化到 `localStorage`，并通过 `useState` 与跨标签页 `storage` 事件保持多视图实时同步。
  - 转发到动态：两段式流程，先按 `groupId` 查询群组 `slug` 拼出规范帖子链接并打开预览确认弹窗，用户确认后再调用 `v2CreatePost` 公开发布；结合 `disposed` 与 `auth.revision` 防止卸载或切号后的过期回调生效。
-->
<script setup lang="ts">
import { Bookmark, BookmarkCheck, Repeat } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { groupBookmarkKey, toggleGroupBookmark } from '@/utils/group-bookmark';
import { getGroup } from '@/services/groups';
import { v2CreatePost } from '@/services/posts';
import { authQueueFor } from '@/services/auth-request-queue';

const props = defineProps<{ groupId: number; postId: number; actor: number }>();
const { t } = useAppLocale();
const localePath = useLocalePath();
const auth = authQueueFor(useNuxtApp());
// 本地收藏键与跨组件共享映射表；兼容无痕模式或存储受限场景
const key = computed(() => groupBookmarkKey(props.actor, props.groupId, props.postId));
const marks = useState<Record<string, boolean>>('group-local-bookmarks', () => ({}));
/** 从 `localStorage` 读取当前帖子的本地书签状态并写入共享映射。 */
function sync() {
  try { marks.value[key.value] = localStorage.getItem(key.value) === '1'; }
  catch { marks.value[key.value] = false; }
}
/** 响应其他标签页对本地存储的变更（`event.key === null` 表示 clear 全清空）。 */
function storage(event: StorageEvent) { if (!event.key || event.key === key.value) sync(); }
onMounted(() => { sync(); window.addEventListener('storage', storage); });
onBeforeUnmount(() => window.removeEventListener('storage', storage));
/** 切换当前群组帖子的本地书签并持久化，写入失败时弹出错误提示。 */
function bookmark() {
  try { toggleGroupBookmark(marks.value, key.value, () => localStorage); } catch {
    toast.error(t('post.feedback.bookmarkFailed'));
  }
}
// 转发预览弹窗状态：url 非空即展示确认对话框；disposed 标记组件卸载状态
const url = ref('');
const pending = ref(false);
let disposed = false;
onBeforeUnmount(() => { disposed = true; });
/**
 * 两阶段转发流程：
 * - `confirm=false`：查询群组 slug 并构造带当前语言前缀的帖子绝对链接，打开确认弹窗；
 * - `confirm=true`：将该链接作为公开帖子正文提交发布。
 */
async function share(confirm: boolean) {
  if (pending.value || auth.isIdentityChanging || (confirm && !url.value)) return;
  const revision = auth.revision;
  // 校验异步请求返回时组件仍存活且当前登录身份未切换
  const current = () => !disposed && auth.revision === revision;
  pending.value = true;
  try {
    if (confirm) {
      await v2CreatePost({ content: url.value, visibility: 'public' });
      if (current()) { url.value = ''; toast.success(t('post.feedback.retweeted')); }
    } else {
      const group = await getGroup(props.groupId);
      if (!group.slug) throw new Error('Missing group slug');
      if (current()) url.value = new URL(localePath(`/groups/${encodeURIComponent(group.slug)}/posts/${props.postId}`), location.origin).href;
    }
  } catch { if (current()) toast.error(t('post.feedback.retweetFailed')); }
  finally { pending.value = false; }
}
</script>

<template>
  <Button variant="ghost" size="sm" :aria-pressed="!!marks[key]" :title="t('groups.posts.localBookmark')" @click.stop="bookmark">
    <component :is="marks[key] ? BookmarkCheck : Bookmark" class="size-4" /><span class="text-xs">{{ t('groups.posts.localBookmark') }}</span>
  </Button>
  <Button variant="ghost" size="icon" :aria-label="t('post.retweet.submit')" :disabled="pending" @click.stop="share(false)"><Repeat class="w3-repost size-4" /></Button>
  <Dialog :open="!!url" @update:open="open => { if (!open && !pending) url = '' }">
    <DialogContent>
      <DialogTitle>{{ t('post.retweet.title') }}</DialogTitle>
      <DialogDescription>{{ t('groups.posts.linkPreview') }}</DialogDescription>
      <p class="break-all rounded-xl bg-secondary p-3 text-sm">{{ url }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="ghost" :disabled="pending" @click="url = ''">{{ t('common.cancel') }}</Button>
        <Button :disabled="pending" @click="share(true)">{{ t('post.retweet.submit') }}</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
