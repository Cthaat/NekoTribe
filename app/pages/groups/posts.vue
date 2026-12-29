<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { FileText, X } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import PostDraftsDialog from '@/components/PostDraftsDialog.vue';
import PostPollEditor from '@/components/PostPollEditor.vue';
import PostPollPanel from '@/components/PostPollPanel.vue';
import PostMarkdown from '@/components/PostMarkdown.vue';
import { openPostPollDraft, postPollPayload, type PostPollDraft } from '@/utils/post-poll-draft';
import {
  markdownBytes, markdownExcerpt, maxMarkdownBytes, validMarkdownBody
} from '@/utils/post-markdown';
import { v2PublishPostDraft, v2SavePostDraft } from '@/api/v2/post-drafts';
import type { V2PostDraft } from '@/types/v2';
import CommentSection from '@/components/CommentSection.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import {
  canPublishGroupPost as canPublish, createGroupPost, getGroupPost
} from '@/services/groups';
import { v2UploadMedia } from '@/api/v2/posts';
import { normalizePublicMediaUrl } from '@/utils/assets';
import type { Group } from '@/types/groups';
import { authQueueFor } from '@/services/auth-request-queue';
import GroupPostFeed from '@/components/groups/GroupPostFeed.vue';
import { useGroupPostFeed } from '@/composables/useGroupPostFeed';
import { useGroupPostDiscussion } from '@/composables/useGroupPostDiscussion';

const feed = useGroupPostFeed();
const {
  t, app, preferenceStore, selectedGroupId, groups, currentUserId,
  selectedGroup, refreshPosts, handleReport, invalidatePosts, resetFeed
} = feed;
const {
  commentDialogOpen, commentPost, citedComment, commentView, pendingCommentLikes, comments,
  commentsLoading, commentsFailed, summaryPending, commentOrder, commentSort, commentsHasNext,
  loadCommentsForPost, handleComment, openCommentPost, changeCommentSort, showAllComments,
  canSummarizeDiscussion, summarizeGroupDiscussion, sendGroupComment, replyToGroupComment,
  handleLikeComment, handleDeleteComment, clearComments, invalidateDiscussion
} = useGroupPostDiscussion(feed);

const route = useRoute();
let routeTargetRequest = 0;
let unsubscribe: (() => void) | undefined;
const composerGroup = ref<Group | null>(null);
const composeContent = ref('');
const composePoll = ref<PostPollDraft | null>(null);
const composeMarkdown = ref(false);
const composeAnnouncement = ref(false);
const draftListOpen = ref(false);
const savedDraftId = ref<number | null>(null);
let composeRequest: AbortController | undefined;
let attachmentRequest: AbortController | undefined;
const uploadingAttachment = ref(false);
const attachments = ref<Array<{ url: string; name: string }>>([]);
const publishing = ref(false);
const composeBytes = computed(() => markdownBytes(composeMarkdown.value ? composeContent.value : composeContent.value.trim()));
const composeLimit = computed(() => composeMarkdown.value ? maxMarkdownBytes : 4000);
const markdownReady = computed(() => !composeMarkdown.value || validMarkdownBody(composeContent.value));
const canSubmitPoll = computed(() => !composePoll.value || !!postPollPayload(composePoll.value));

function canPublishAnnouncement(group: Group): boolean {
  return group.membershipStatus === 'active' &&
    ['owner', 'admin', 'moderator'].some(role => role === group.membershipRole);
}

function closeComposer(): void {
  attachmentRequest?.abort();
  attachmentRequest = undefined;
  uploadingAttachment.value = false;
  attachments.value = [];
  composeRequest?.abort();
  composeRequest = undefined;
  publishing.value = false;
  composerGroup.value = null;
  composeContent.value = '';
  composePoll.value = null;
  composeMarkdown.value = false;
  composeAnnouncement.value = false;
  draftListOpen.value = false;
  savedDraftId.value = null;
}

async function attachGroupImage(event: Event): Promise<void> {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  const group = composerGroup.value;
  if (!file || !group || selectedGroup.value?.id !== group.id ||
      !canPublish(selectedGroup.value) || publishing.value || uploadingAttachment.value ||
      authQueueFor(app).isIdentityChanging) return;
  if (file.type && !file.type.startsWith('image/')) {
    toast.error(t('groups.posts.manualAttachmentFailed'));
    return;
  }
  const revision = preferenceStore.authRevision();
  const controller = new AbortController();
  attachmentRequest = controller;
  uploadingAttachment.value = true;
  const current = () => attachmentRequest === controller &&
    preferenceStore.isAuthCurrent(revision) && composerGroup.value?.id === group.id;
  const form = new FormData();
  form.append('file', file);
  form.append('alt_text', file.name);
  try {
    const media = await v2UploadMedia(form, controller.signal);
    if (!current()) return;
    const url = media.public_url?.trim();
    if (media.media_type !== 'image' || !url || url.includes(',') ||
        !/^(?:https?:\/\/[^/]+|\/(?!\/))/i.test(url)) {
      throw Error('Invalid group image receipt');
    }
    if (attachments.value.some(item => item.url === url)) return;
    const next = [...attachments.value, { url, name: file.name }];
    if (new TextEncoder().encode(next.map(item => item.url).join(',')).length > 2000) {
      toast.error(t('groups.posts.manualAttachmentLimit'));
      return;
    }
    attachments.value = next;
  } catch {
    if (current()) toast.error(t('groups.posts.manualAttachmentFailed'));
  } finally {
    if (attachmentRequest === controller) {
      attachmentRequest = undefined;
      uploadingAttachment.value = false;
    }
  }
}

function resumeGroupDraft(draft: V2PostDraft) {
  const {payload} = draft;
  if (payload.group_id === null || payload.group_id !== composerGroup.value?.id || publishing.value) return;
  savedDraftId.value = draft.draft_id;
  composeMarkdown.value = payload.markdown !== undefined;
  composeContent.value = payload.markdown ?? payload.content;
  composeAnnouncement.value = payload.is_announcement ?? false;
  composePoll.value = payload.poll ? openPostPollDraft(payload.poll) : null;
  attachments.value = (payload.media_urls ?? []).map((url,index) => ({url,name:t('post.drafts.attachment',{index:index+1})}));
}

async function submitGroupPost(purpose: 'publish' | 'save'): Promise<void> {
  const group = composerGroup.value;
  if (!group || selectedGroup.value?.id !== group.id || !canPublish(selectedGroup.value) ||
      publishing.value || uploadingAttachment.value || (purpose === 'publish' && !composeBytes.value) ||
      composeBytes.value > composeLimit.value || !markdownReady.value ||
      authQueueFor(app).isIdentityChanging) return;
  const poll = postPollPayload(composePoll.value);
  if (composePoll.value && !poll) return;
  const revision = preferenceStore.authRevision();
  const controller = new AbortController();
  composeRequest = controller;
  publishing.value = true;
  const current = () => composeRequest === controller &&
    preferenceStore.isAuthCurrent(revision) && composerGroup.value?.id === group.id;
  try {
    const markdown = composeMarkdown.value ? composeContent.value : undefined;
    const payload = {
      ...(poll ? {poll} : {}),
      ...(markdown === undefined ? {} : {markdown}),
      content: markdown === undefined ? composeContent.value.trim() : markdownExcerpt(markdown),
      media_urls: attachments.value.map(item => item.url),
      is_announcement: composeAnnouncement.value && canPublishAnnouncement(selectedGroup.value)
    };
    if (purpose === 'save' || savedDraftId.value !== null) {
      const saved = await app.runWithContext(() => v2SavePostDraft({group_id:group.id,...payload},savedDraftId.value,controller.signal));
      if (!current()) return;
      savedDraftId.value = saved.draft_id;
      if (purpose === 'save') {
        toast.success(t('post.drafts.saved'));
        return;
      }
      await app.runWithContext(() => v2PublishPostDraft(saved.draft_id,controller.signal));
    } else {
      await createGroupPost(group.id, payload, controller.signal);
    }
    if (!current()) return;
    closeComposer();
    toast.success(t('groups.posts.manualPublished'));
    await app.runWithContext(refreshPosts);
  } catch {
    if (current()) {
      if (purpose === 'publish' && savedDraftId.value === null) closeComposer();
      toast.error(t(purpose === 'save' ? 'post.drafts.saveFailed' : 'groups.posts.manualPublishFailed'));
    }
  } finally {
    if (composeRequest === controller) {
      composeRequest = undefined;
      publishing.value = false;
    }
  }
}

watch(selectedGroupId, closeComposer, { flush: 'sync' });
onMounted(() => {
  const queue = authQueueFor(app);
  unsubscribe = queue.subscribe(() => {
    clearComments();
    closeComposer();
    resetFeed();
    if (!queue.isIdentityChanging && currentUserId.value > 0) void openRouteTarget();
  });
  void openRouteTarget();
});
onBeforeUnmount(() => {
  closeComposer();
  unsubscribe?.();
  invalidatePosts();
  invalidateDiscussion();
  routeTargetRequest++;
});
watch(() => route.fullPath, () => {
  clearComments();
  void openRouteTarget();
});

function routeGroupPostId(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.trim() !== raw ||
      !/^[1-9][0-9]{0,15}$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
}

async function openRouteTarget() {
  const revision = preferenceStore.authRevision();
  const currentPath = route.fullPath;
  const request = ++routeTargetRequest;
  const current = () => request === routeTargetRequest &&
    preferenceStore.isAuthCurrent(revision) && route.fullPath === currentPath;
  const groupId = routeGroupPostId(route.query.group);
  const postId = routeGroupPostId(route.query.post);
  const knowledgeCitation = route.query.source === 'knowledge';
  if (groupId !== undefined && !knowledgeCitation) {
    selectedGroupId.value = String(groupId);
  }
  if (groupId !== undefined && postId !== undefined && route.query.report !== '1') {
    if (!knowledgeCitation) void app.runWithContext(refreshPosts);
    const target = routeGroupPostId(route.query.comment);
    try {
      const post = await app.runWithContext(() => getGroupPost(groupId, postId));
      if (current()) {
        if (knowledgeCitation) {
          if (post.group?.privacy !== 'public' || post.group.isActive !== true) {
            throw Error('GROUP_SOURCE_UNAVAILABLE');
          }
          selectedGroupId.value = String(groupId);
          void app.runWithContext(refreshPosts);
        }
        await app.runWithContext(() => openCommentPost(post, target));
      }
    } catch {
      if (current()) {
        toast.error(t('aiGroupDraft.sourceUnavailable'));
      }
    }
    return;
  }
  await refreshPosts();
  if (!current()) return;
  if (postId === undefined) return;
  if (route.query.report === '1') {
    handleReport(postId);
  } else if (route.query.comments === '1') {
    await handleComment(postId);
  }
}
</script>

<template>
  <GroupPostFeed :feed="feed" @compose="composerGroup = $event" @comment="handleComment">
    <template #composer>
      <Dialog :open="composerGroup !== null" @update:open="open => { if (!open) closeComposer() }">
        <DialogContent v-if="composerGroup">
          <DialogHeader>
            <DialogTitle>{{ t('groups.posts.manualPublish') }} · {{ composerGroup.name }}</DialogTitle>
          </DialogHeader>
          <Label for="manual-group-post">{{ t('groups.posts.manualContent') }}</Label>
          <Textarea id="manual-group-post" v-model="composeContent" :disabled="publishing" rows="5" />
          <PostPollEditor v-model="composePoll" :disabled="publishing || uploadingAttachment" />
          <div class="flex flex-wrap items-center gap-3">
            <label class="flex items-center gap-2 text-sm">
              <input v-model="composeMarkdown" type="checkbox" :disabled="publishing" />{{ t('post.markdown.mode') }}
            </label>
            <span v-if="composeMarkdown" class="text-xs" :class="composeBytes > composeLimit ? 'text-destructive' : 'text-muted-foreground'">
              {{ t('post.markdown.size', {used:composeBytes,limit:composeLimit}) }}
            </span>
          </div>
          <p v-if="!composeMarkdown && composeBytes > composeLimit" class="text-sm text-destructive" role="alert">
            {{ t('groups.posts.manualTooLong') }}
          </p>
          <label v-if="canPublishAnnouncement(composerGroup)" class="flex items-center gap-2 text-sm">
            <input v-model="composeAnnouncement" type="checkbox" :disabled="publishing" />
            {{ t('groups.posts.manualAnnouncement') }}
          </label>
          <div class="grid gap-2">
            <Label for="manual-group-image">{{ t('groups.posts.manualAttachment') }}</Label>
            <input id="manual-group-image" type="file" accept="image/*"
              :disabled="publishing || uploadingAttachment" @change="attachGroupImage" />
            <p v-if="uploadingAttachment" class="text-sm text-muted-foreground" role="status">{{ t('groups.posts.manualUploading') }}</p>
            <ul v-if="attachments.length" class="flex max-h-36 flex-wrap gap-2 overflow-auto">
              <li v-for="item in attachments" :key="item.url" class="relative">
                <img :src="normalizePublicMediaUrl(item.url)" :alt="item.name" class="size-20 rounded-md object-cover" />
                <Button size="icon" variant="secondary" class="absolute right-0 top-0 size-6"
                  :aria-label="t('groups.posts.manualRemoveAttachment')"
                  :disabled="publishing || uploadingAttachment"
                  @click="attachments = attachments.filter(image => image.url !== item.url)">
                  <X class="size-4" />
                </Button>
              </li>
            </ul>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" :disabled="publishing || uploadingAttachment" @click="draftListOpen = true">{{ t('post.drafts.title') }}</Button>
            <Button type="button" size="sm" variant="outline" :disabled="publishing || uploadingAttachment || composeBytes > composeLimit || !markdownReady || !canSubmitPoll" @click="submitGroupPost('save')">{{ t('post.drafts.save') }}</Button>
            <span v-if="savedDraftId !== null" class="text-xs text-muted-foreground">{{ t('post.drafts.editing') }}</span>
          </div>
          <PostDraftsDialog v-model:open="draftListOpen" :group-id="composerGroup.id" @resume="resumeGroupDraft"
            @removed="id => { if (id === savedDraftId) savedDraftId = null }" />
          <DialogFooter>
            <Button :disabled="publishing || uploadingAttachment || !composeBytes || composeBytes > composeLimit || !markdownReady || !canSubmitPoll" @click="submitGroupPost('publish')">
              {{ t('groups.posts.manualPublish') }}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </template>

    <template #discussion>
      <Dialog v-model:open="commentDialogOpen">
        <DialogContent
          class="flex max-h-[88vh] max-w-3xl flex-col overflow-hidden rounded-xl border-border/60 p-0"
        >
          <DialogHeader
            class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
          >
            <DialogTitle
              class="flex items-center gap-2 text-base font-semibold tracking-tight"
            >
              <span
                class="flex h-7 w-7 items-center justify-center rounded-md bg-primary/10 text-primary"
              >
                <FileText class="h-4 w-4" />
              </span>
              {{ t('comment.title') }}
            </DialogTitle>
            <p
              v-if="commentPost?.group"
              class="pl-9 text-xs text-muted-foreground"
            >
              {{ commentPost.group.name }}
            </p>
            <div v-if="commentPost?.markdown" class="max-h-52 overflow-y-auto pl-9"><PostMarkdown :source="commentPost.markdown" /></div>
            <p v-else-if="commentPost" class="max-h-32 overflow-y-auto whitespace-pre-wrap break-words pl-9 text-sm">{{ commentPost.content }}</p>
            <PostPollPanel v-if="commentPost?.poll && commentPost.groupId" :key="commentPost.poll.poll_id"
              :poll="commentPost.poll" :post-id="commentPost.id" :group-id="commentPost.groupId"
              :can-vote="groups.some(group => group.id === commentPost?.groupId && canPublish(group))" />
            <Button v-if="canSummarizeDiscussion" variant="outline" size="sm"
              class="w-fit" :disabled="summaryPending" @click="summarizeGroupDiscussion">
              {{ t(summaryPending ? 'common.loading' : 'aiWriting.summarizePost') }}
            </Button>
          </DialogHeader>
          <div
            v-if="commentsLoading && !comments.length && citedComment !== undefined"
            class="grid gap-3 p-6"
          >
            <Skeleton class="h-20 w-full" />
            <Skeleton class="h-16 w-full" />
          </div>
          <div v-else class="min-h-0 flex-1 overflow-y-auto">
            <div v-if="citedComment === undefined" class="px-6 pt-3">
              <Select :model-value="commentSort" @update:model-value="changeCommentSort">
                <SelectTrigger class="w-36" :aria-label="t('groups.posts.commentOrder.label')">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="order in commentOrder" :key="order" :value="order">
                    {{ t(`groups.posts.commentOrder.${order}`) }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div v-if="citedComment !== undefined" class="px-6 pt-3">
              <p v-if="!commentsFailed && !comments.length" role="status">{{ t('aiKnowledge.citedCommentMissing') }}</p>
              <Button type="button" variant="ghost" @click="showAllComments">{{ t('aiKnowledge.allComments') }}</Button>
            </div>
            <div v-if="commentsFailed && commentPost" class="px-6 pt-3">
              <Button variant="outline" @click="loadCommentsForPost(commentPost)">{{ t('common.retry') }}</Button>
            </div>
            <CommentSection
              v-if="commentPost"
              :key="commentView"
              :comments="comments"
              :post-id="commentPost.id"
              :pending-like-ids="pendingCommentLikes"
              :allow-comment="commentPost.group?.canComment === true"
              :comment-byte-limit="1000"
              enable-delete
              :submit-comment="sendGroupComment"
              :submit-reply="replyToGroupComment"
              @like-comment="handleLikeComment"
              @delete-comment="handleDeleteComment"
            />
            <div v-if="commentsHasNext || commentsLoading" class="px-6 pb-4">
              <Button v-if="commentPost" variant="outline" :disabled="commentsLoading"
                @click="loadCommentsForPost(commentPost, true)">
                {{ commentsLoading ? t('common.loading') : t('common.loadMore') }}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </template>
  </GroupPostFeed>
</template>
