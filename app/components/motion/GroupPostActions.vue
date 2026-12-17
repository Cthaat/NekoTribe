<script setup lang="ts">
import { Bookmark, BookmarkCheck, Repeat } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { groupBookmarkKey } from '@/utils/group-bookmark';
import { getGroup, setGroupPostBookmarkStatus } from '@/services/groups';
import { v2CreatePost } from '@/services/posts';
import { authQueueFor } from '@/services/auth-request-queue';

const props = defineProps<{
  groupId: number;
  postId: number;
  actor: number;
  bookmarked?: boolean;
}>();

const emit = defineEmits<{
  'update:bookmarked': [value: boolean];
}>();

const { t } = useAppLocale();
const localePath = useLocalePath();
const auth = authQueueFor(useNuxtApp());
const key = computed(() => groupBookmarkKey(props.actor, props.groupId, props.postId));
const marks = useState<Record<string, boolean>>('group-local-bookmarks', () => ({}));
const bookmarkPending = ref(false);

const isBookmarked = computed(() => {
  if (Object.hasOwn(marks.value, key.value)) return !!marks.value[key.value];
  return !!props.bookmarked;
});

watch(
  () => [key.value, props.bookmarked] as const,
  ([k, serverVal]) => {
    if (typeof serverVal === 'boolean') {
      marks.value[k] = serverVal;
    }
  },
  { immediate: true }
);

function mirrorLocal(value: boolean) {
  try {
    if (value) localStorage.setItem(key.value, '1');
    else localStorage.removeItem(key.value);
  } catch {}
}

let disposed = false;
onBeforeUnmount(() => { disposed = true; });

async function bookmark() {
  if (bookmarkPending.value || auth.isIdentityChanging) return;
  const revision = auth.revision;
  const current = () => !disposed && auth.revision === revision;
  const previous = isBookmarked.value;
  const next = !previous;
  marks.value[key.value] = next;
  bookmarkPending.value = true;
  try {
    const result = await setGroupPostBookmarkStatus(props.groupId, props.postId, next);
    if (!current()) return;
    marks.value[key.value] = result.is_bookmarked;
    mirrorLocal(result.is_bookmarked);
    emit('update:bookmarked', result.is_bookmarked);
    toast.success(t(result.is_bookmarked ? 'post.feedback.bookmarked' : 'post.feedback.unbookmarked'));
  } catch {
    if (!current()) return;
    marks.value[key.value] = previous;
    toast.error(t('post.feedback.bookmarkFailed'));
  } finally {
    bookmarkPending.value = false;
  }
}

const url = ref('');
const pending = ref(false);
async function share(confirm: boolean) {
  if (pending.value || auth.isIdentityChanging || (confirm && !url.value)) return;
  const revision = auth.revision;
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
  <Button
    variant="ghost"
    size="sm"
    :disabled="bookmarkPending"
    :aria-pressed="isBookmarked"
    :aria-label="t(isBookmarked ? 'post.actions.removeBookmark' : 'post.actions.addBookmark')"
    :title="t(isBookmarked ? 'post.actions.removeBookmark' : 'post.actions.addBookmark')"
    :class="[
      'h-9 gap-1.5 rounded-md transition-colors duration-[var(--dur-fast)]',
      isBookmarked ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
    ]"
    @click.stop="bookmark"
  >
    <component :is="isBookmarked ? BookmarkCheck : Bookmark" class="size-4" aria-hidden="true" />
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
