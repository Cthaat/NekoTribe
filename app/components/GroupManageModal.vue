<!--
  群组综合管理弹窗组件（GroupManageModal）
  职责：为群主、管理员及版主提供一站式群组管理界面，涵盖基础设置（含头像裁剪与封面上传）、待审/正式成员管理、邀请链接、AI 草稿、群知识库文档（B23 特性门控）、审计日志及解散群组危险区。
  上游/下游：由父页面传入 open 与 group；调用 services/groups、v2UploadMedia 执行写操作，成功后派发 updated / deleted 同步父级状态；订阅 authQueueFor 监听身份切换。
  关键不变量：各管理页签严格按成员角色与运行时特性开关门控，权限丧失时自动回退至 settings；成员与邀请请求使用独立 AbortController + auth.revision 校验防竞态与跨账号污染；成员写操作通过 actionKey 互斥锁串行化；退出或关闭时释放头像裁剪 ObjectURL。
-->
<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  reactive,
  ref,
  shallowRef,
  watch
} from 'vue';
import {
  AlertTriangle,
  Camera,
  Check,
  Clock,
  Copy,
  Crown,
  ImagePlus,
  Link,
  Loader2,
  RefreshCw,
  Save,
  Search,
  Settings,
  Trash2,
  UserMinus,
  Users,
  Volume2,
  VolumeX,
  X
} from 'lucide-vue-next';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@/components/ui/tabs';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'vue-sonner';
import { useCopyFeedback } from '@/composables/useCopyFeedback';
import GroupAvatarCropDialog from './GroupAvatarCropDialog.vue';
import GroupDraftPanel from './GroupDraftPanel.vue';
import GroupKnowledgeDocsPanel from './b23/GroupKnowledgeDocsPanel.vue';
import { isB23AiReadingEnabled } from '@/utils/b23-ai-reading';
import { canUseGroupDrafts } from '@/utils/group-draft-access';
import {
  approveGroupMember,
  changeGroupMemberRole,
  createGroupInviteData,
  deleteGroup,
  getGroup,
  listGroupInvites,
  listGroupMembers,
  muteGroupMember,
  removeGroupMember,
  transferGroupOwnership,
  unmuteGroupMember,
  updateGroup
} from '@/services/groups';
import { v2UploadMedia } from '@/services';
import { authQueueFor } from '@/services/auth-request-queue';
import type {
  Group,
  GroupCategory,
  GroupMember,
  GroupPrivacy,
  GroupRole,
  UpdateGroupData
} from '@/types/groups';
import type {
  V2GroupInvite,
  V2GroupPostPermission
} from '@/types/v2';
import { normalizeAssetUrl } from '@/utils/assets';

const props = defineProps<{
  open: boolean;
  group: Group | null;
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'updated', group: Group): void;
  (e: 'deleted', groupId: number): void;
}>();

const { t, locale } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);

// 当前激活的管理页签及按角色/特性开关动态派生的页签访问权限（权限失效时自动回退至基础设置）
const activeTab = ref('settings');
const canOpenAuditLogs = computed(() => props.group?.membershipStatus === 'active' &&
  ['owner', 'admin', 'moderator'].includes(props.group.membershipRole || ''));
watch(canOpenAuditLogs, allowed => {
  if (!allowed && activeTab.value === 'audit') activeTab.value = 'settings';
});
const canOpenGroupDrafts = computed(() => canUseGroupDrafts(props.group));
watch(canOpenGroupDrafts, allowed => {
  if (!allowed && activeTab.value === 'ai') activeTab.value = 'settings';
});
const b23AiReadingEnabled = computed(() =>
  isB23AiReadingEnabled(useRuntimeConfig().public)
);
const canOpenKnowledgeDocs = computed(
  () => b23AiReadingEnabled.value && canTransferOwnership.value
);
watch(canOpenKnowledgeDocs, allowed => {
  if (!allowed && activeTab.value === 'knowledge') {
    activeTab.value = 'settings';
  }
});

// 成员与邀请列表的分页状态、加载态、在途请求控制器，以及表单/上传/操作互斥锁状态
const members = shallowRef<GroupMember[]>([]);
const memberPage = ref(0);
const hasMoreMembers = ref(false);
let memberRequest: AbortController | undefined;
const invites = shallowRef<V2GroupInvite[]>([]);
const invitePage = ref(1);
const hasMoreInvites = ref(false);
const inviteLoadFailed = ref(false);
let inviteRequest: AbortController | undefined;
const memberSearch = ref('');
const deleteConfirm = ref('');
const inviteMaxUses = ref(100);
const inviteExpireHours = ref(168);
const loadingMembers = ref(false);
const loadingInvites = ref(false);
const saving = ref(false);
const deleting = ref(false);
const creatingInvite = ref(false);
const actionKey = ref<string | null>(null);
const avatarInputRef = ref<HTMLInputElement | null>(null);
const coverInputRef = ref<HTMLInputElement | null>(null);
const uploadingAvatar = ref(false);
const uploadingCover = ref(false);
const avatarCropDialogOpen = ref(false);
const avatarCropSourceUrl = ref<string | null>(null);
const avatarCropFileName = ref('avatar.jpg');

// 群组基础设置表单草稿模型，与后端 UpdateGroupData 结构对齐
const form = reactive<UpdateGroupData>({
  name: '',
  description: '',
  avatar: '',
  coverImage: '',
  privacy: 'public',
  joinApproval: false,
  postPermission: 'all',
  category: null,
  tags: []
});
const tagsText = ref('');

const privacyOptions: Array<{
  value: GroupPrivacy;
  labelKey: string;
}> = [
  { value: 'public', labelKey: 'groups.filters.privacy.public' },
  { value: 'private', labelKey: 'groups.filters.privacy.private' },
  { value: 'secret', labelKey: 'groups.filters.privacy.secret' }
];

const categoryOptions = [
  { value: 'tech' as const, labelKey: 'groups.filters.category.tech' },
  { value: 'game' as const, labelKey: 'groups.filters.category.game' },
  { value: 'music' as const, labelKey: 'groups.filters.category.music' },
  { value: 'art' as const, labelKey: 'groups.filters.category.art' },
  { value: 'life' as const, labelKey: 'groups.filters.category.life' },
  { value: 'study' as const, labelKey: 'groups.filters.category.study' },
  { value: 'work' as const, labelKey: 'groups.filters.category.work' },
  { value: 'other' as const, labelKey: 'groups.filters.category.other' }
];

const postPermissionOptions: Array<{
  value: V2GroupPostPermission;
  labelKey: string;
}> = [
  {
    value: 'all',
    labelKey: 'groups.manage.postPermission.all'
  },
  {
    value: 'moderator_up',
    labelKey: 'groups.manage.postPermission.moderator_up'
  },
  {
    value: 'admin_only',
    labelKey: 'groups.manage.postPermission.admin_only'
  }
];

const roleOptions: Array<{
  value: Exclude<GroupRole, 'owner'>;
  labelKey: string;
}> = [
  { value: 'member', labelKey: 'groups.member.roles.member' },
  {
    value: 'moderator',
    labelKey: 'groups.member.roles.moderator'
  },
  { value: 'admin', labelKey: 'groups.member.roles.admin' }
];

// 操作权限分级：设置编辑限群主/管理员，成员审核与禁言包含版主，群主转让仅限活跃群主本人
const canEditSettings = computed(
  () =>
    props.group?.isOwner ||
    props.group?.membershipRole === 'admin'
);
const canModerateMembers = computed(
  () =>
    canEditSettings.value ||
    props.group?.membershipRole === 'moderator'
);
const canTransferOwnership = computed(
  () => props.group?.isOwner === true && props.group.membershipStatus === 'active'
);

// 从已加载成员中拆分待审批申请列表
const pendingMembers = computed(() =>
  members.value.filter(member => member.status === 'pending')
);

// 过滤出非待审批成员，并在前端按昵称或用户名进行即时模糊搜索
const managedMembers = computed(() => {
  const query = memberSearch.value.trim().toLowerCase();
  const activeMembers = members.value.filter(
    member => member.status !== 'pending'
  );
  if (!query) return activeMembers;
  return activeMembers.filter(
    member =>
      member.nickname.toLowerCase().includes(query) ||
      member.username.toLowerCase().includes(query)
  );
});

const activeMemberCount = computed(
  () => props.group?.memberCount ?? 0
);

// 语义胶囊徽章的基础样式及隐私/成员状态/邀请有效性的色彩映射
const PILL_BASE =
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium';

const privacyPillClassMap: Record<GroupPrivacy, string> = {
  public:
    'border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300',
  private:
    'border-amber-200/60 bg-amber-100/60 text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300',
  secret:
    'border-rose-200/60 bg-rose-100/60 text-rose-700 dark:border-rose-900/40 dark:bg-rose-950/40 dark:text-rose-300'
};

function privacyPillClass(privacy: GroupPrivacy): string {
  return `${PILL_BASE} ${privacyPillClassMap[privacy]}`;
}

function statusPillClass(status: string): string {
  if (status === 'active') {
    return `${PILL_BASE} border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300`;
  }
  if (status === 'pending') {
    return `${PILL_BASE} border-amber-200/60 bg-amber-100/60 text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300`;
  }
  if (status === 'muted' || status === 'banned') {
    return `${PILL_BASE} border-rose-200/60 bg-rose-100/60 text-rose-700 dark:border-rose-900/40 dark:bg-rose-950/40 dark:text-rose-300`;
  }
  return `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
}

function invitePillClass(isValid: boolean): string {
  return isValid
    ? `${PILL_BASE} border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300`
    : `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
}

// 用当前群组快照复位表单、上传状态、删除确认词与激活页签
function resetForm(group: Group): void {
  form.name = group.name;
  form.description = group.description;
  form.avatar = group.avatar;
  form.coverImage = group.coverImage ?? '';
  form.privacy = group.privacy;
  form.joinApproval = group.joinApproval;
  form.postPermission = group.postPermission;
  form.category = group.category ?? null;
  form.tags = group.tags ?? [];
  tagsText.value = (group.tags ?? []).join(', ');
  deleteConfirm.value = '';
  memberSearch.value = '';
  uploadingAvatar.value = false;
  uploadingCover.value = false;
  resetAvatarInput();
  resetCoverInput();
  closeAvatarCropDialog();
  activeTab.value = 'settings';
}

// 重新拉取服务端最新群组详情并向上游同步
async function refreshGroup(): Promise<void> {
  if (!props.group) return;
  const updated = await getGroup(props.group.id);
  emit('updated', updated);
}

// 中止成员分页请求并清空本地成员缓存
function clearMembers() {
  memberRequest?.abort();
  memberRequest = undefined;
  members.value = [];
  memberPage.value = 0;
  hasMoreMembers.value = false;
  loadingMembers.value = false;
}

// 分页加载群成员列表（append=false 重载首页，append=true 追加下一页并按 id 去重合并）；通过 auth.revision 与 groupId 防止过时响应写入
async function loadMembers(append = false): Promise<void> {
  const groupId = props.group?.id;
  if (!props.open || !groupId || auth.isIdentityChanging) return;
  if (append && (loadingMembers.value || !hasMoreMembers.value)) return;
  if (!append) clearMembers();
  const request = new AbortController();
  const revision = auth.revision;
  const page = memberPage.value + 1;
  const stillCurrent = () => memberRequest === request && auth.revision === revision &&
    props.open && props.group?.id === groupId;
  memberRequest = request;
  loadingMembers.value = true;
  try {
    const result = await app.runWithContext(() => listGroupMembers(groupId, page, request.signal));
    if (!stillCurrent()) return;
    const byId = new Map(members.value.map(member => [member.id, member]));
    for (const member of result.members) byId.set(member.id, member);
    members.value = [...byId.values()];
    memberPage.value = page;
    hasMoreMembers.value = result.hasNext;
  } catch (error) {
    if (!stillCurrent()) return;
    toast.error(t('groups.manage.feedback.loadMembersFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    if (stillCurrent()) loadingMembers.value = false;
  }
}

// 中止邀请列表请求并清空本地邀请记录
function clearInvites() {
  inviteRequest?.abort();
  inviteRequest = undefined;
  invites.value = [];
  invitePage.value = 1;
  hasMoreInvites.value = false;
  inviteLoadFailed.value = false;
  loadingInvites.value = false;
}

// 按页加载当前群组的邀请码列表（仅具备管理权限的活跃成员触发），并校验所有返回项均归属当前 groupId
async function loadInvites(page = 1): Promise<void> {
  const groupId = props.group?.id;
  clearInvites();
  if (!props.open || !groupId || props.group?.membershipStatus !== 'active' ||
      !canModerateMembers.value || auth.isIdentityChanging) return;
  const request = new AbortController();
  const revision = auth.revision;
  const current = () => inviteRequest === request && auth.revision === revision &&
    props.open && props.group?.id === groupId;
  inviteRequest = request;
  invitePage.value = page;
  loadingInvites.value = true;
  try {
    const result = await app.runWithContext(() => listGroupInvites(groupId, page, request.signal));
    if (!current()) return;
    if (result.items.some(invite => invite.group?.group_id !== groupId)) throw Error('Invalid invite scope');
    invites.value = result.items;
    hasMoreInvites.value = result.meta?.has_next === true;
  } catch {
    if (current()) inviteLoadFailed.value = true;
  } finally {
    if (current()) loadingInvites.value = false;
  }
}

// 并行刷新成员与邀请两类管理数据
async function reloadManagementData(): Promise<void> {
  await Promise.all([loadMembers(), loadInvites()]);
}

// 监听弹窗开关、群组 ID 及成员身份变化：关闭时清理请求；同群组权限变更时保留未保存表单仅刷新数据；切换群组或新打开时全量复位
watch(
  () => [props.open, props.group?.id, props.group?.membershipRole, props.group?.membershipStatus] as const,
  async ([isOpen, groupId], previous) => {
    if (!isOpen || !props.group) {
      clearMembers();
      clearInvites();
      return;
    }
    if (previous?.[0] && groupId === previous[1]) {
      await reloadManagementData();
      return;
    }
    resetForm(props.group);
    await reloadManagementData();
  },
  { immediate: true }
);
// 登录身份切换时立即中止并清空成员与邀请缓存，避免展示旧账号的管理数据
const stopManagementSessionListener = auth.subscribe(() => {
  clearMembers();
  clearInvites();
});

// 下拉选择器写回守卫：仅接受白名单枚举值，防止非法字符串写入表单状态
function updatePrivacy(value: unknown): void {
  const next = String(value);
  if (
    next === 'public' ||
    next === 'private' ||
    next === 'secret'
  ) {
    form.privacy = next;
  }
}

function updatePostPermission(value: unknown): void {
  const next = String(value);
  if (
    next === 'all' ||
    next === 'admin_only' ||
    next === 'moderator_up'
  ) {
    form.postPermission = next;
  }
}

function updateCategory(value: unknown): void {
  const next = String(value);
  if (
    next === 'tech' ||
    next === 'game' ||
    next === 'music' ||
    next === 'art' ||
    next === 'life' ||
    next === 'study' ||
    next === 'work' ||
    next === 'other'
  ) {
    form.category = next as GroupCategory;
  }
}

// 规范化用户输入的标签字符串：按中英文逗号/空白拆分、剥离前导 #、单标签截断 50 字符、大小写无关去重，最多保留 8 个
function normalizeTags(value: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value.split(/[,，\s]+/)) {
    const tag = raw.replace(/^#/, '').trim().slice(0, 50);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length >= 8) break;
  }
  return result;
}

// 清空 file input 的 value，确保用户重复选择同名文件时仍能触发 change 事件
function resetAvatarInput(): void {
  if (avatarInputRef.value) {
    avatarInputRef.value.value = '';
  }
}

function resetCoverInput(): void {
  if (coverInputRef.value) {
    coverInputRef.value.value = '';
  }
}

function triggerAvatarUpload(): void {
  if (
    !canEditSettings.value ||
    uploadingAvatar.value ||
    avatarCropDialogOpen.value
  ) {
    return;
  }
  avatarInputRef.value?.click();
}

function triggerCoverUpload(): void {
  if (!canEditSettings.value || uploadingCover.value) return;
  coverInputRef.value?.click();
}

function clearAvatar(): void {
  if (!canEditSettings.value || uploadingAvatar.value) return;
  form.avatar = '';
  resetAvatarInput();
}

function clearCover(): void {
  if (!canEditSettings.value || uploadingCover.value) return;
  form.coverImage = '';
  resetCoverInput();
}

// 校验上传文件的 MIME 类型必须为图片且体积未超出阈值（头像 5MB / 封面 8MB）
function isValidImageFile(file: File, maxSizeInMB: number): boolean {
  if (!file.type.startsWith('image/')) {
    toast.error(t('avatar.validation.imageOnly'));
    return false;
  }

  if (file.size > maxSizeInMB * 1024 * 1024) {
    toast.error(
      t('avatar.validation.maxSize', { size: maxSizeInMB })
    );
    return false;
  }

  return true;
}

// 将群头像或封面图上传至媒体服务并返回公开访问 URL
async function uploadGroupImage(
  file: File,
  altText: string
): Promise<string> {
  const body = new FormData();
  body.append('file', file);
  body.append('alt_text', altText || file.name);
  const media = await v2UploadMedia(body);
  return media.public_url;
}

// 释放浏览器为本地预览生成的临时 Blob URL，避免内存泄漏
function revokeObjectUrl(url: string | null): void {
  if (url) {
    URL.revokeObjectURL(url);
  }
}

// 关闭头像裁剪弹窗并回收当前临时预览 URL
function closeAvatarCropDialog(): void {
  avatarCropDialogOpen.value = false;
  revokeObjectUrl(avatarCropSourceUrl.value);
  avatarCropSourceUrl.value = null;
}

// 为选中的头像文件创建本地预览 URL 并打开方形裁剪弹窗
function openAvatarCropDialog(file: File): void {
  closeAvatarCropDialog();
  avatarCropFileName.value = file.name || 'avatar.jpg';
  avatarCropSourceUrl.value = URL.createObjectURL(file);
  avatarCropDialogOpen.value = true;
}

// 头像文件选择回调：校验通过后进入裁剪步骤，不直接上传原图
async function handleAvatarSelected(event: Event): Promise<void> {
  const target = event.target as HTMLInputElement | null;
  const file = target?.files?.[0];
  resetAvatarInput();

  if (!file || !isValidImageFile(file, 5)) return;

  openAvatarCropDialog(file);
}

// 头像裁剪确认回调：上传裁剪后的图片并写回表单 form.avatar
async function handleAvatarCropApply(file: File): Promise<void> {
  closeAvatarCropDialog();
  uploadingAvatar.value = true;
  try {
    form.avatar = await uploadGroupImage(
      file,
      form.name || props.group?.name || file.name
    );
  } catch (error) {
    toast.error(t('avatar.feedback.uploadFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    uploadingAvatar.value = false;
  }
}

// 封面图选择回调：校验大小上限（8MB）后直接上传并回填 form.coverImage
async function handleCoverSelected(event: Event): Promise<void> {
  const target = event.target as HTMLInputElement | null;
  const file = target?.files?.[0];
  resetCoverInput();

  if (!file || !isValidImageFile(file, 8)) return;

  uploadingCover.value = true;
  try {
    form.coverImage = await uploadGroupImage(
      file,
      form.name || props.group?.name || file.name
    );
  } catch (error) {
    toast.error(t('avatar.feedback.uploadFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    uploadingCover.value = false;
  }
}

// 变更指定成员的角色（仅允许在 admin / moderator / member 间切换）
function updateMemberRole(
  member: GroupMember,
  value: unknown
): void {
  const next = String(value);
  if (
    next !== 'admin' &&
    next !== 'moderator' &&
    next !== 'member'
  ) {
    return;
  }
  void runMemberAction(
    `role-${member.userId}`,
    async () => {
      await changeGroupMemberRole(
        props.group?.id ?? 0,
        member.userId,
        next
      );
      toast.success(
        t('groups.manage.feedback.memberUpdated')
      );
    }
  );
}

function formatDate(value: string | null): string {
  if (!value) return t('groups.manage.never');
  return new Date(value).toLocaleString(
    locale.value === 'zh' ? 'zh-CN' : 'en-US',
    {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }
  );
}

function statusLabel(status: string): string {
  const keys: Record<string, string> = {
    active: 'groups.manage.status.active',
    pending: 'groups.manage.status.pending',
    muted: 'groups.manage.status.muted',
    banned: 'groups.manage.status.banned'
  };
  return t(keys[status] ?? 'groups.manage.status.unknown');
}

// 将数值收敛为 >= 1 的正整数，非法输入回退默认值（用于校验邀请上限与有效小时数）
function positiveInteger(
  value: unknown,
  fallback: number
): number {
  const next = Number(value);
  if (!Number.isFinite(next)) return fallback;
  return Math.max(Math.trunc(next), 1);
}

function muteActionLabel(member: GroupMember): string {
  return member.isMuted
    ? t('groups.member.actions.unmute')
    : t('groups.member.actions.mute');
}

// 构造完整可分享的群邀请绝对链接；SSR 环境下返回站内相对路径
function inviteUrl(invite: V2GroupInvite): string | null {
  if (!invite.invite_code) return null;
  const path = `/groups/invite/${invite.invite_code}`;
  if (typeof window === 'undefined') return path;
  return new URL(path, window.location.origin).toString();
}

const { isCopied: isInviteCopied, markCopied: markInviteCopied } = useCopyFeedback();

async function copyText(value: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard) {
    return false;
  }
  await navigator.clipboard.writeText(value);
  return true;
}

// 保存群组基础设置（校验群名非空、裁剪首尾空白并规范化标签），成功后派发 updated 同步外层
async function saveSettings(): Promise<void> {
  if (!props.group) return;
  if (!form.name.trim()) {
    toast.error(t('groups.manage.validation.nameRequired'));
    return;
  }

  saving.value = true;
  try {
    const updated = await updateGroup(props.group.id, {
      ...form,
      name: form.name.trim(),
      description: form.description.trim(),
      avatar: form.avatar.trim(),
      coverImage: form.coverImage.trim(),
      category: form.category,
      tags: normalizeTags(tagsText.value)
    });
    emit('updated', updated);
    toast.success(t('groups.manage.feedback.updated'));
  } catch (error) {
    toast.error(t('groups.manage.feedback.updateFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    saving.value = false;
  }
}

// 成员管理操作统一执行器：通过 actionKey 串行互斥，完成后重载成员列表，并在影响群汇总信息时同步刷新群对象
async function runMemberAction(
  key: string,
  action: () => Promise<void>,
  refreshGroupAfter = false
): Promise<void> {
  if (!props.group || actionKey.value) return;
  actionKey.value = key;
  try {
    await action();
    await loadMembers();
    if (refreshGroupAfter) {
      await refreshGroup();
    }
  } catch (error) {
    toast.error(t('groups.manage.feedback.memberFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    actionKey.value = null;
  }
}

// 审核待入群申请；仅审批通过时才需要刷新群成员总数（refreshGroupAfter = approved）
async function approveMember(
  member: GroupMember,
  approved: boolean
): Promise<void> {
  await runMemberAction(
    `${approved ? 'approve' : 'reject'}-${member.id}`,
    async () => {
      await approveGroupMember(
        props.group?.id ?? 0,
        member.id,
        approved
      );
      toast.success(
        approved
          ? t('groups.manage.feedback.memberApproved')
          : t('groups.manage.feedback.memberRejected')
      );
    },
    approved
  );
}

// 切换成员禁言状态：未禁言时默认执行 24 小时禁言
async function toggleMute(member: GroupMember): Promise<void> {
  await runMemberAction(
    `mute-${member.userId}`,
    async () => {
      if (member.isMuted) {
        await unmuteGroupMember(
          props.group?.id ?? 0,
          member.userId
        );
        toast.success(
          t('groups.member.feedback.unmuted')
        );
      } else {
        await muteGroupMember(
          props.group?.id ?? 0,
          member.userId,
          24,
          t('groups.manage.defaultMuteReason')
        );
        toast.success(t('groups.member.feedback.muted'));
      }
    }
  );
}

// 移出指定群成员并刷新群组人数统计
async function removeMember(
  member: GroupMember
): Promise<void> {
  await runMemberAction(
    `remove-${member.userId}`,
    async () => {
      await removeGroupMember(
        props.group?.id ?? 0,
        member.userId
      );
      toast.success(t('groups.member.feedback.removed'));
    },
    true
  );
}

// 将群主身份转让给目标活跃成员并刷新群组权限信息
async function transferOwnership(
  member: GroupMember
): Promise<void> {
  await runMemberAction(
    `transfer-${member.userId}`,
    async () => {
      await transferGroupOwnership(
        props.group?.id ?? 0,
        member.userId
      );
      toast.success(
        t('groups.manage.feedback.ownershipTransferred')
      );
    },
    true
  );
}

// 创建新的公开群邀请链接，自动将生成的完整链接写入剪贴板并刷新邀请列表
async function createInvite(): Promise<void> {
  if (!props.group || creatingInvite.value) return;
  creatingInvite.value = true;
  try {
    inviteMaxUses.value = positiveInteger(
      inviteMaxUses.value,
      100
    );
    inviteExpireHours.value = positiveInteger(
      inviteExpireHours.value,
      168
    );
    const invite = await createGroupInviteData(
      props.group.id,
      inviteMaxUses.value,
      inviteExpireHours.value
    );
    if (invite.invite_url) {
      const url =
        typeof window === 'undefined'
          ? invite.invite_url
          : new URL(
              invite.invite_url,
              window.location.origin
            ).toString();
      await copyText(url);
    }
    toast.success(t('groups.manage.feedback.inviteCreated'));
    await loadInvites();
  } catch (error) {
    toast.error(t('groups.feedback.inviteFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    creatingInvite.value = false;
  }
}

// 复制有效且非定向私邀的群邀请链接，并触发短暂的已复制图标反馈
async function copyInvite(invite: V2GroupInvite): Promise<void> {
  if (!invite.is_valid || invite.invitee) return;
  const url = inviteUrl(invite);
  if (!url) return;
  if (await copyText(url)) {
    markInviteCopied(`invite:${invite.invite_id}`);
  }
  toast.success(t('groups.feedback.inviteCopied'));
}

// 解散当前群组：强校验用户完整输入群名以防误删，成功后通知父组件移除并关闭弹窗
async function deleteCurrentGroup(): Promise<void> {
  if (!props.group || deleteConfirm.value !== props.group.name) {
    toast.error(t('groups.manage.validation.deleteConfirm'));
    return;
  }
  deleting.value = true;
  try {
    await deleteGroup(props.group.id);
    toast.success(t('groups.manage.feedback.deleted'));
    emit('deleted', props.group.id);
    emit('update:open', false);
  } catch (error) {
    toast.error(t('groups.manage.feedback.deleteFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    deleting.value = false;
  }
}

// 组件卸载时取消身份监听、中止在途请求并回收裁剪预览 ObjectURL
onBeforeUnmount(() => {
  stopManagementSessionListener();
  clearMembers();
  clearInvites();
  closeAvatarCropDialog();
});
</script>

<template>
  <Dialog
    :open="open"
    @update:open="emit('update:open', $event)"
  >
    <DialogContent
      class="flex max-h-[calc(100dvh-1rem)] max-w-5xl flex-col overflow-hidden rounded-xl border-border/60 p-0"
    >
      <template v-if="group">
        <DialogHeader
          class="border-b border-border/60 bg-background/60 px-5 py-4 backdrop-blur"
        >
          <div class="flex items-start justify-between gap-4">
            <div class="flex min-w-0 items-center gap-3">
              <Avatar class="h-12 w-12 ring-1 ring-border">
                <AvatarImage
                  :src="group.avatar"
                  :alt="group.name"
                />
                <AvatarFallback
                  class="bg-primary/10 text-base font-semibold text-primary"
                >
                  {{ group.name.slice(0, 1) }}
                </AvatarFallback>
              </Avatar>
              <div class="min-w-0 grid gap-1">
                <DialogTitle
                  class="truncate text-base font-semibold tracking-tight"
                >
                  {{ t('groups.manage.title', { name: group.name }) }}
                </DialogTitle>
                <p class="truncate text-xs text-muted-foreground">
                  {{ t('groups.manage.description') }}
                </p>
              </div>
            </div>
            <div class="hidden items-center gap-1.5 md:flex">
              <span
                class="inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
              >
                <Users class="h-3 w-3" />
                {{ t('groups.stats.membersCount', { count: activeMemberCount }) }}
              </span>
              <span :class="privacyPillClass(group.privacy)">
                {{ t(`groups.filters.privacy.${group.privacy}`) }}
              </span>
            </div>
          </div>
        </DialogHeader>

        <Tabs
          v-model="activeTab"
          class="flex min-h-0 flex-1 flex-col"
        >
          <div class="overflow-x-auto border-b border-border/60 px-4 pt-4 pb-3 sm:px-5">
            <TabsList
              class="flex w-max min-w-full shadow-xs sm:w-full [&>*]:flex-1"
            >
              <TabsTrigger value="settings" class="text-xs font-medium">
                {{ t('groups.manage.tabs.settings') }}
              </TabsTrigger>
              <TabsTrigger value="members" class="text-xs font-medium">
                {{ t('groups.manage.tabs.members') }}
              </TabsTrigger>
              <TabsTrigger value="invites" class="text-xs font-medium">
                {{ t('groups.manage.tabs.invites') }}
              </TabsTrigger>
              <TabsTrigger v-if="canOpenGroupDrafts" value="ai" class="text-xs font-medium">
                {{ t('aiGroupDraft.title') }}
              </TabsTrigger>
              <TabsTrigger v-if="canOpenKnowledgeDocs" value="knowledge" class="text-xs font-medium">
                {{ t('b23.knowledge.tab') }}
              </TabsTrigger>
              <TabsTrigger v-if="canOpenAuditLogs" value="audit" class="text-xs font-medium">
                {{ t('groups.audit.title') }}
              </TabsTrigger>
              <TabsTrigger value="danger" class="text-xs font-medium">
                {{ t('groups.manage.tabs.danger') }}
              </TabsTrigger>
            </TabsList>
          </div>

          <ScrollArea class="flex-1 min-h-0">
            <div class="px-4 py-4 sm:px-5 sm:py-5">
              <!-- 页签 1：群组基础资料、头像/封面上传与入群/发帖权限配置 -->
              <TabsContent value="settings" class="mt-0 grid gap-5">
                <section
                  class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none"
                >
                  <div class="flex items-center gap-2">
                    <span
                      class="flex h-7 w-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
                    >
                      <Settings class="h-4 w-4" />
                    </span>
                    <h3 class="text-sm font-semibold tracking-tight">
                      {{ t('groups.manage.tabs.settings') }}
                    </h3>
                  </div>

                  <div class="grid gap-4 md:grid-cols-2">
                    <div class="grid gap-1.5">
                      <Label
                        for="manage-group-name"
                        class="text-xs font-medium"
                      >
                        {{ t('groups.manage.fields.name') }}
                      </Label>
                      <Input
                        id="manage-group-name"
                        v-model="form.name"
                        maxlength="50"
                        class="h-9 shadow-xs"
                        :disabled="!canEditSettings"
                      />
                    </div>
                    <div class="grid gap-1.5">
                      <Label class="text-xs font-medium">
                        {{ t('groups.manage.fields.privacy') }}
                      </Label>
                      <Select
                        :model-value="form.privacy"
                        :disabled="!canEditSettings"
                        @update:model-value="updatePrivacy"
                      >
                        <SelectTrigger class="h-9 shadow-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem
                            v-for="option in privacyOptions"
                            :key="option.value"
                            :value="option.value"
                          >
                            {{ t(option.labelKey) }}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div class="grid gap-1.5">
                    <Label
                      for="manage-group-description"
                      class="text-xs font-medium"
                    >
                      {{ t('groups.manage.fields.description') }}
                    </Label>
                    <Textarea
                      id="manage-group-description"
                      v-model="form.description"
                      maxlength="500"
                      class="min-h-24 resize-none shadow-xs"
                      :disabled="!canEditSettings"
                    />
                  </div>

                  <div class="grid gap-4 md:grid-cols-2">
                    <div class="grid gap-1.5">
                      <Label class="text-xs font-medium">
                        {{ t('groups.manage.fields.category') }}
                      </Label>
                      <Select
                        :model-value="form.category ?? ''"
                        :disabled="!canEditSettings"
                        @update:model-value="updateCategory"
                      >
                        <SelectTrigger class="h-9 shadow-xs">
                          <SelectValue
                            :placeholder="t('groups.create.categoryPlaceholder')"
                          />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem
                            v-for="option in categoryOptions"
                            :key="option.value"
                            :value="option.value"
                          >
                            {{ t(option.labelKey) }}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div class="grid gap-1.5">
                      <Label
                        for="manage-group-tags"
                        class="text-xs font-medium"
                      >
                        {{ t('groups.manage.fields.tags') }}
                      </Label>
                      <Input
                        id="manage-group-tags"
                        v-model="tagsText"
                        :placeholder="t('groups.create.tagsPlaceholder')"
                        maxlength="160"
                        class="h-9 shadow-xs"
                        :disabled="!canEditSettings"
                      />
                      <p class="text-[11px] text-muted-foreground">
                        {{ t('groups.create.tagsHint') }}
                      </p>
                    </div>
                  </div>
                </section>

                <section
                  class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none"
                >
                  <div class="flex items-center gap-2">
                    <span
                      class="flex h-7 w-7 items-center justify-center rounded-md bg-violet-500/10 text-violet-600 dark:text-violet-400"
                    >
                      <ImagePlus class="h-4 w-4" />
                    </span>
                    <h3 class="text-sm font-semibold tracking-tight">
                      {{ t('groups.manage.fields.cover') }}
                    </h3>
                  </div>

                  <div class="grid gap-4 md:grid-cols-[220px_minmax(0,1fr)]">
                    <div class="grid gap-2">
                      <Label
                        for="manage-group-avatar"
                        class="text-xs font-medium"
                      >
                        {{ t('groups.manage.fields.avatar') }}
                      </Label>
                      <input
                        ref="avatarInputRef"
                        type="file"
                        accept="image/png,image/jpeg,image/gif,image/webp"
                        class="hidden"
                        @change="handleAvatarSelected"
                      >
                      <div class="flex items-center gap-3">
                        <Avatar class="h-16 w-16 ring-1 ring-border">
                          <AvatarImage
                            v-if="form.avatar"
                            :src="normalizeAssetUrl(form.avatar)"
                          />
                          <AvatarFallback
                            class="bg-primary/10 text-base font-semibold text-primary"
                          >
                            {{ form.name.slice(0, 1) || '?' }}
                          </AvatarFallback>
                        </Avatar>
                        <div class="flex gap-2">
                          <button
                            type="button"
                            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                            :disabled="
                              !canEditSettings || uploadingAvatar
                            "
                            :aria-label="
                              t('groups.manage.fields.avatar')
                            "
                            @click="triggerAvatarUpload"
                          >
                            <Loader2
                              v-if="uploadingAvatar"
                              class="h-3.5 w-3.5 animate-spin"
                            />
                            <Camera v-else class="h-3.5 w-3.5" />
                          </button>
                          <button
                            v-if="form.avatar"
                            type="button"
                            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                            :disabled="
                              !canEditSettings || uploadingAvatar
                            "
                            :aria-label="t('common.cancel')"
                            @click="clearAvatar"
                          >
                            <X class="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <Input
                        id="manage-group-avatar"
                        v-model="form.avatar"
                        class="h-9 shadow-xs"
                        :disabled="!canEditSettings"
                      />
                    </div>
                    <div class="grid gap-2">
                      <div class="flex items-center justify-between gap-3">
                        <Label
                          for="manage-group-cover"
                          class="text-xs font-medium"
                        >
                          {{ t('groups.manage.fields.cover') }}
                        </Label>
                        <div class="flex shrink-0 gap-2">
                          <input
                            ref="coverInputRef"
                            type="file"
                            accept="image/png,image/jpeg,image/gif,image/webp"
                            class="hidden"
                            @change="handleCoverSelected"
                          >
                          <button
                            type="button"
                            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                            :disabled="
                              !canEditSettings || uploadingCover
                            "
                            :aria-label="
                              t('groups.manage.fields.cover')
                            "
                            @click="triggerCoverUpload"
                          >
                            <Loader2
                              v-if="uploadingCover"
                              class="h-3.5 w-3.5 animate-spin"
                            />
                            <ImagePlus v-else class="h-3.5 w-3.5" />
                          </button>
                          <button
                            v-if="form.coverImage"
                            type="button"
                            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                            :disabled="
                              !canEditSettings || uploadingCover
                            "
                            :aria-label="t('common.cancel')"
                            @click="clearCover"
                          >
                            <X class="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <div
                        class="relative h-32 overflow-hidden rounded-lg border border-border/60 bg-muted/40"
                      >
                        <img
                          v-if="form.coverImage"
                          :src="normalizeAssetUrl(form.coverImage)"
                          :alt="form.name"
                          class="h-full w-full object-cover"
                        >
                        <div
                          v-else
                          class="flex h-full items-center justify-center text-muted-foreground"
                        >
                          <ImagePlus class="h-6 w-6" />
                        </div>
                      </div>
                      <Input
                        id="manage-group-cover"
                        v-model="form.coverImage"
                        class="h-9 shadow-xs"
                        :disabled="!canEditSettings"
                      />
                    </div>
                  </div>
                </section>

                <section
                  class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none"
                >
                  <div class="flex items-center gap-2">
                    <span
                      class="flex h-7 w-7 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                    >
                      <Users class="h-4 w-4" />
                    </span>
                    <h3 class="text-sm font-semibold tracking-tight">
                      {{ t('groups.manage.fields.postPermission') }}
                    </h3>
                  </div>

                  <div class="grid gap-4 md:grid-cols-2">
                    <div
                      class="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 p-3"
                    >
                      <div class="min-w-0 grid gap-0.5">
                        <Label class="text-xs font-medium">
                          {{ t('groups.manage.fields.joinApproval') }}
                        </Label>
                        <p class="text-[11px] text-muted-foreground">
                          {{ t('groups.manage.fields.joinApprovalHint') }}
                        </p>
                      </div>
                      <Switch
                        :model-value="form.joinApproval"
                        :disabled="!canEditSettings"
                        @update:model-value="
                          form.joinApproval = Boolean($event)
                        "
                      />
                    </div>

                    <div class="grid gap-1.5">
                      <Label class="text-xs font-medium">
                        {{ t('groups.manage.fields.postPermission') }}
                      </Label>
                      <Select
                        :model-value="form.postPermission"
                        :disabled="!canEditSettings"
                        @update:model-value="updatePostPermission"
                      >
                        <SelectTrigger class="h-9 shadow-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem
                            v-for="option in postPermissionOptions"
                            :key="option.value"
                            :value="option.value"
                          >
                            {{ t(option.labelKey) }}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </section>
              </TabsContent>

              <!-- 页签 2：待审核入群队列、成员搜索分页与角色/禁言/转让/移出操作 -->
              <TabsContent value="members" class="mt-0 grid gap-5">
                <section
                  v-if="pendingMembers.length > 0"
                  class="grid gap-3 rounded-xl border border-amber-500/30 bg-amber-50/40 p-4 dark:bg-amber-950/20"
                >
                  <div class="flex items-center gap-2">
                    <span
                      class="flex h-7 w-7 items-center justify-center rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400"
                    >
                      <Clock class="h-4 w-4" />
                    </span>
                    <h3 class="text-sm font-semibold tracking-tight">
                      {{ t('groups.manage.pendingTitle', { count: pendingMembers.length }) }}
                    </h3>
                  </div>
                  <div class="grid gap-2">
                    <div
                      v-for="member in pendingMembers"
                      :key="member.id"
                      class="flex flex-col gap-3 rounded-lg border border-border/60 bg-card p-3 shadow-xs sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div class="flex min-w-0 items-center gap-3">
                        <Avatar class="h-9 w-9 ring-1 ring-border">
                          <AvatarImage
                            :src="member.avatar"
                            :alt="member.nickname"
                          />
                          <AvatarFallback
                            class="bg-primary/10 text-xs font-semibold text-primary"
                          >
                            {{ member.nickname.slice(0, 1) }}
                          </AvatarFallback>
                        </Avatar>
                        <div class="min-w-0">
                          <div class="truncate text-sm font-medium">
                            {{ member.nickname }}
                          </div>
                          <div class="truncate text-xs text-muted-foreground">
                            @{{ member.username }}
                          </div>
                        </div>
                      </div>
                      <div
                        class="grid w-full grid-cols-2 gap-2 sm:w-auto sm:flex sm:shrink-0"
                      >
                        <Button
                          variant="outline"
                          class="h-8 rounded-md shadow-xs"
                          :disabled="
                            !canModerateMembers || !!actionKey
                          "
                          @click="approveMember(member, false)"
                        >
                          <X class="h-3.5 w-3.5" />
                          {{ t('groups.manage.actions.reject') }}
                        </Button>
                        <Button
                          class="h-8 rounded-md shadow-xs"
                          :disabled="
                            !canModerateMembers || !!actionKey
                          "
                          @click="approveMember(member, true)"
                        >
                          <Check class="h-3.5 w-3.5" />
                          {{ t('groups.manage.actions.approve') }}
                        </Button>
                      </div>
                    </div>
                  </div>
                </section>

                <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <div class="relative min-w-0 sm:flex-1">
                    <Search
                      class="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                    />
                    <Input
                      v-model="memberSearch"
                      class="h-9 pl-9 shadow-xs"
                      :placeholder="t('groups.manage.memberSearch')"
                    />
                  </div>
                  <Button
                    variant="outline"
                    class="h-9 w-full rounded-md shadow-xs sm:w-auto"
                    :disabled="loadingMembers"
                    @click="loadMembers()"
                  >
                    <RefreshCw
                      :class="[
                        'h-3.5 w-3.5',
                        { 'animate-spin': loadingMembers }
                      ]"
                    />
                    {{ t('common.refresh') }}
                  </Button>
                </div>

                <div class="grid gap-2">
                  <div
                    v-for="member in managedMembers"
                    :key="member.id"
                    class="grid gap-3 rounded-lg border border-border/60 bg-card p-3 shadow-xs transition-shadow hover:shadow-sm md:grid-cols-[minmax(0,1fr)_160px_auto]"
                  >
                    <div class="flex min-w-0 items-center gap-3">
                      <Avatar class="h-10 w-10 ring-1 ring-border">
                        <AvatarImage
                          :src="member.avatar"
                          :alt="member.nickname"
                        />
                        <AvatarFallback
                          class="bg-primary/10 text-xs font-semibold text-primary"
                        >
                          {{ member.nickname.slice(0, 1) }}
                        </AvatarFallback>
                      </Avatar>
                      <div class="min-w-0">
                        <div class="flex items-center gap-2">
                          <span class="truncate text-sm font-medium">
                            {{ member.nickname }}
                          </span>
                          <span :class="statusPillClass(member.status)">
                            {{ statusLabel(member.status) }}
                          </span>
                        </div>
                        <div class="truncate text-xs text-muted-foreground">
                          @{{ member.username }} ·
                          {{ t('groups.member.joinedAt', { date: formatDate(member.joinedAt) }) }}
                        </div>
                      </div>
                    </div>

                    <Select
                      :model-value="member.role"
                      :disabled="
                        !canEditSettings ||
                        member.role === 'owner' ||
                        !!actionKey
                      "
                      @update:model-value="
                        updateMemberRole(member, $event)
                      "
                    >
                      <SelectTrigger class="h-8 shadow-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem
                          v-if="member.role === 'owner'"
                          value="owner"
                          disabled
                        >
                          {{ t('groups.member.roles.owner') }}
                        </SelectItem>
                        <template v-else>
                          <SelectItem
                            v-for="option in roleOptions"
                            :key="option.value"
                            :value="option.value"
                          >
                            {{ t(option.labelKey) }}
                          </SelectItem>
                        </template>
                      </SelectContent>
                    </Select>

                    <div class="flex justify-end gap-1">
                      <button
                        v-if="member.role !== 'owner'"
                        type="button"
                        class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                        :aria-label="muteActionLabel(member)"
                        :title="muteActionLabel(member)"
                        :disabled="!canModerateMembers || !!actionKey"
                        @click="toggleMute(member)"
                      >
                        <component
                          :is="member.isMuted ? Volume2 : VolumeX"
                          class="h-3.5 w-3.5"
                        />
                      </button>
                      <button
                        v-if="
                          canTransferOwnership &&
                          member.role !== 'owner' &&
                          member.status === 'active'
                        "
                        type="button"
                        class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-amber-500 transition hover:bg-amber-500/10 hover:text-amber-600 disabled:opacity-50"
                        :aria-label="
                          t('groups.manage.actions.transferOwnership')
                        "
                        :title="
                          t('groups.manage.actions.transferOwnership')
                        "
                        :disabled="!!actionKey"
                        @click="transferOwnership(member)"
                      >
                        <Crown class="h-3.5 w-3.5" />
                      </button>
                      <button
                        v-if="member.role !== 'owner'"
                        type="button"
                        class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-rose-500 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-50"
                        :aria-label="t('groups.member.actions.remove')"
                        :title="t('groups.member.actions.remove')"
                        :disabled="!canModerateMembers || !!actionKey"
                        @click="removeMember(member)"
                      >
                        <UserMinus class="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div
                    v-if="!loadingMembers && managedMembers.length === 0"
                    class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/60 bg-muted/10 py-10 text-sm text-muted-foreground"
                  >
                    <span
                      class="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60"
                    >
                      <Users class="h-5 w-5" />
                    </span>
                    {{ t('groups.manage.emptyMembers') }}
                  </div>
                  <Button v-if="hasMoreMembers" variant="outline" class="w-full"
                    :disabled="loadingMembers || !!actionKey" @click="loadMembers(true)">
                    {{ t('common.loadMore') }}
                  </Button>
                </div>
              </TabsContent>

              <!-- 页签 3：群邀请链接创建、使用计数查看与一键复制 -->
              <TabsContent value="invites" class="mt-0 grid gap-5">
                <section
                  class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none"
                >
                  <div class="flex items-center gap-2">
                    <span
                      class="flex h-7 w-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
                    >
                      <Link class="h-4 w-4" />
                    </span>
                    <h3 class="text-sm font-semibold tracking-tight">
                      {{ t('groups.manage.invites.create') }}
                    </h3>
                  </div>
                  <div class="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
                    <div class="grid gap-1.5">
                      <Label
                        for="invite-max-uses"
                        class="text-xs font-medium"
                      >
                        {{ t('groups.manage.invites.maxUses') }}
                      </Label>
                      <Input
                        id="invite-max-uses"
                        v-model.number="inviteMaxUses"
                        type="number"
                        min="1"
                        class="h-9 shadow-xs tabular-nums"
                      />
                    </div>
                    <div class="grid gap-1.5">
                      <Label
                        for="invite-expire-hours"
                        class="text-xs font-medium"
                      >
                        {{ t('groups.manage.invites.expireHours') }}
                      </Label>
                      <Input
                        id="invite-expire-hours"
                        v-model.number="inviteExpireHours"
                        type="number"
                        min="1"
                        class="h-9 shadow-xs tabular-nums"
                      />
                    </div>
                    <Button
                      class="h-9 w-full rounded-md shadow-xs md:w-auto"
                      :disabled="
                        !canModerateMembers || creatingInvite
                      "
                      @click="createInvite"
                    >
                      <Loader2
                        v-if="creatingInvite"
                        class="h-3.5 w-3.5 animate-spin"
                      />
                      <Link v-else class="h-3.5 w-3.5" />
                      {{ t('groups.manage.invites.create') }}
                    </Button>
                  </div>
                </section>

                <div class="grid gap-2">
                  <div
                    v-for="invite in invites"
                    :key="invite.invite_id"
                    class="grid gap-3 rounded-lg border border-border/60 bg-card p-3 shadow-xs transition-shadow hover:shadow-sm md:grid-cols-[minmax(0,1fr)_120px_140px_auto] md:items-center"
                  >
                    <div class="min-w-0 grid gap-1">
                      <div class="flex min-w-0 flex-wrap items-center gap-2">
                        <span
                          class="break-all rounded-md bg-muted/40 px-2 py-0.5 font-mono text-xs"
                        >
                          {{ invite.invitee ? '@' + invite.invitee.username : invite.invite_code || '-' }}
                        </span>
                        <span :class="invitePillClass(invite.is_valid)">
                          {{ invite.status }}
                        </span>
                      </div>
                      <p class="truncate text-[11px] text-muted-foreground">
                        {{ t('groups.manage.invites.expiresAt', { date: formatDate(invite.expires_at) }) }}
                      </p>
                    </div>
                    <div class="text-xs tabular-nums text-muted-foreground">
                      <span class="font-medium text-foreground">
                        {{ invite.used_count }}
                      </span>
                      / {{ invite.max_uses ?? '-' }}
                    </div>
                    <div class="truncate text-xs text-muted-foreground">
                      {{ invite.inviter.display_name || invite.inviter.username }}
                    </div>
                    <div class="flex justify-end">
                      <button
                        type="button"
                        class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
                        :aria-label="
                          t('groups.manage.actions.copyInvite')
                        "
                        :title="
                          t('groups.manage.actions.copyInvite')
                        "
                        :disabled="!invite.is_valid || !!invite.invitee || !invite.invite_code"
                        @click="copyInvite(invite)"
                      >
                        <span class="stateful-btn-stack">
                          <span class="stateful-btn-layer" :data-active="isInviteCopied(`invite:${invite.invite_id}`) ? 'false' : 'true'" :aria-hidden="isInviteCopied(`invite:${invite.invite_id}`)">
                            <Copy class="h-3.5 w-3.5" />
                          </span>
                          <span class="stateful-btn-layer" :data-active="isInviteCopied(`invite:${invite.invite_id}`) ? 'true' : 'false'" :aria-hidden="!isInviteCopied(`invite:${invite.invite_id}`)">
                            <Check class="h-3.5 w-3.5 text-emerald-500" />
                          </span>
                        </span>
                      </button>
                    </div>
                  </div>

                  <div
                    v-if="!loadingInvites && !inviteLoadFailed && invites.length === 0"
                    class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/60 bg-muted/10 py-10 text-sm text-muted-foreground"
                  >
                    <span
                      class="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60"
                    >
                      <Link class="h-5 w-5" />
                    </span>
                    {{ t('groups.manage.invites.empty') }}
                  </div>
                  <p v-if="loadingInvites" role="status" class="text-sm text-muted-foreground">{{ t('common.loading') }}</p>
                  <p v-else-if="inviteLoadFailed" role="alert" class="text-sm text-destructive">{{ t('groups.manage.feedback.loadInvitesFailed') }}</p>
                  <div v-if="!loadingInvites" class="flex flex-wrap gap-2">
                    <Button v-if="inviteLoadFailed" variant="outline" @click="loadInvites(invitePage)">{{ t('common.retry') }}</Button>
                    <Button v-if="invitePage > 1" variant="outline" @click="loadInvites(invitePage - 1)">{{ t('groups.audit.previous') }}</Button>
                    <Button v-if="hasMoreInvites" variant="outline" @click="loadInvites(invitePage + 1)">{{ t('groups.audit.next') }}</Button>
                  </div>
                </div>
              </TabsContent>

              <!-- 延迟挂载子面板（AI 草稿 / 群知识库 / 审计日志）：仅在弹窗打开且激活对应页签时实例化 -->
              <TabsContent v-if="canOpenGroupDrafts" value="ai" class="mt-0">
                <GroupDraftPanel v-if="open && activeTab === 'ai' && canOpenGroupDrafts" :key="group.id" :group-id="group.id" />
              </TabsContent>
              <TabsContent v-if="canOpenKnowledgeDocs" value="knowledge" class="mt-0">
                <GroupKnowledgeDocsPanel v-if="open && activeTab === 'knowledge' && canOpenKnowledgeDocs" :key="group.id" :group-id="group.id" />
              </TabsContent>
              <TabsContent v-if="canOpenAuditLogs" value="audit" class="mt-0">
                <GroupAuditLogPanel v-if="open && activeTab === 'audit'" :key="group.id" :group-id="group.id" />
              </TabsContent>

              <!-- 危险操作页签：仅限群主在完整输入群名称后执行不可逆解散 -->
              <TabsContent value="danger" class="mt-0 grid gap-4">
                <section
                  class="grid gap-4 rounded-xl border border-rose-500/30 bg-rose-50/40 p-5 shadow-none dark:bg-rose-950/20"
                >
                  <div class="flex items-start gap-3">
                    <span
                      class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-rose-500/10 text-rose-600 dark:text-rose-400"
                    >
                      <AlertTriangle class="h-4 w-4" />
                    </span>
                    <div class="grid gap-1">
                      <h3 class="text-sm font-semibold tracking-tight">
                        {{ t('groups.manage.danger.title') }}
                      </h3>
                      <p class="text-xs text-muted-foreground">
                        {{ t('groups.manage.danger.description') }}
                      </p>
                    </div>
                  </div>
                  <div class="grid gap-2">
                    <Label
                      for="delete-confirm"
                      class="text-xs font-medium"
                    >
                      {{ t('groups.manage.danger.confirmLabel', { name: group.name }) }}
                    </Label>
                    <Input
                      id="delete-confirm"
                      v-model="deleteConfirm"
                      class="h-9 shadow-xs"
                      :disabled="!group.isOwner"
                      :placeholder="group.name"
                    />
                    <Button
                      variant="destructive"
                      class="h-9 rounded-md shadow-xs"
                      :disabled="
                        !group.isOwner ||
                        deleting ||
                        deleteConfirm !== group.name
                      "
                      @click="deleteCurrentGroup"
                    >
                      <Loader2
                        v-if="deleting"
                        class="h-3.5 w-3.5 animate-spin"
                      />
                      <Trash2 v-else class="h-3.5 w-3.5" />
                      {{ t('groups.manage.danger.delete') }}
                    </Button>
                  </div>
                </section>
              </TabsContent>
            </div>
          </ScrollArea>
        </Tabs>

        <DialogFooter
          class="flex flex-col-reverse gap-2 border-t border-border/60 bg-background/60 px-5 py-3 backdrop-blur sm:flex-row sm:justify-end"
        >
          <Button
            variant="outline"
            class="h-9 rounded-md shadow-xs"
            @click="emit('update:open', false)"
          >
            <X class="h-3.5 w-3.5" />
            {{ t('common.close') }}
          </Button>
          <Button
            v-if="activeTab === 'settings'"
            class="h-9 rounded-md shadow-xs"
            :disabled="
              !canEditSettings ||
              saving ||
              uploadingAvatar ||
              uploadingCover
            "
            @click="saveSettings"
          >
            <Loader2
              v-if="saving"
              class="h-3.5 w-3.5 animate-spin"
            />
            <Save v-else class="h-3.5 w-3.5" />
            {{
              saving
                ? t('groups.manage.saving')
                : t('groups.manage.save')
            }}
          </Button>
        </DialogFooter>
      </template>
    </DialogContent>
  </Dialog>

  <!-- 群头像方形裁剪子弹窗，应用后回调 handleAvatarCropApply 执行上传 -->
  <GroupAvatarCropDialog
    v-model:open="avatarCropDialogOpen"
    :source-url="avatarCropSourceUrl"
    :file-name="avatarCropFileName"
    :alt="form.name || group?.name || t('groups.manage.fields.avatar')"
    @update:open="
      value => {
        if (!value) closeAvatarCropDialog()
      }
    "
    @apply="handleAvatarCropApply"
  />
</template>
