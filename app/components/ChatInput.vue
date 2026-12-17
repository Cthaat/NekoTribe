<!--
  文件职责：通用聊天消息编辑器组件（频道聊天与私信面板复用），负责文本编辑、光标插入（表情/@提及/#频道/贴纸）、多附件校验与本地预览管理。
  核心流程：用户在文本域输入或选择附件 -> 校验数量/体积/非空约束 -> 调用父组件注入的 sendMessage 异步发送 -> 仅发送成功时清空草稿并释放 ObjectURL。
  上下游交互：依赖 ChatRoom 等父组件传入 sendMessage、replyTo、members、channels 与 disabled 状态；向上派发 cancel-reply 与 typing 事件。
  关键不变量：所有通过 URL.createObjectURL 生成的图片预览句柄必须在移除、发送成功、禁用清空或组件卸载时统一释放，防止内存泄漏。
-->
<script setup lang="ts">
import { ref, computed, nextTick, onBeforeUnmount, watch } from 'vue';
import {
  Smile,
  Paperclip,
  Image as ImageIcon,
  AtSign,
  Hash,
  X,
  Reply,
  Gift,
  FileText
} from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import AppSendButton from '@/components/app/AppSendButton.vue';
import { Textarea } from '@/components/ui/textarea';
import {
  Popover,
  PopoverContent,
  PopoverTrigger
} from '@/components/ui/popover';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@/components/ui/tooltip';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import type { ChatMessageType } from './ChatMessage.vue';
import type { ChatMember } from './ChatMemberList.vue';
import type { Channel } from './ChatChannelList.vue';
const { t } = useAppLocale();

/** 兼容原生 textarea DOM 节点与 UI 包装组件实例的 ref 形态 */
type TextareaRef =
  | HTMLTextAreaElement
  | { $el?: HTMLTextAreaElement };

/** 组件入参：频道上下文、引用回复目标、禁用态、候选列表及异步发送函数 */
const props = defineProps<{
  channelName?: string;
  placeholder?: string;
  replyTo?: ChatMessageType | null;
  disabled?: boolean;
  disabledReason?: string;
  members?: ChatMember[];
  channels?: Channel[];
  sendMessage: (content: string, attachments?: File[]) => Promise<boolean>;
}>();

/** 组件事件：取消当前回复引用、上报输入中状态 */
const emit = defineEmits<{
  (e: 'cancel-reply'): void;
  (e: 'typing', active: boolean): void;
}>();

const message = ref('');
const textareaRef = ref<TextareaRef | null>(null);
const attachmentInputRef = ref<HTMLInputElement | null>(null);
const imageInputRef = ref<HTMLInputElement | null>(null);
const attachments = ref<File[]>([]);
/** 附件校验失败对应的 i18n 文案 key，空串表示无错误 */
const attachmentError = ref('');
/** 缓存图片附件到本地 Blob 预览 URL 的映射，用于复用及生命周期释放 */
const attachmentPreviews = new Map<File, string>();
/** 发送提交锁，避免连续回车或重复点击触发并发发送 */
const isSubmitting = ref(false);
const isEmojiPickerOpen = ref(false);
const isMentionPickerOpen = ref(false);
const isChannelPickerOpen = ref(false);
const isStickerPickerOpen = ref(false);
const mentionSearch = ref('');
const channelSearch = ref('');

/** 单条消息最多附带文件数与单文件最大字节数（500MB） */
const MAX_ATTACHMENTS = 32;
const MAX_ATTACHMENT_BYTES = 500 * 1024 * 1024;

/** 通用附件选择器接受的 MIME 类型与常见文档/压缩包后缀白名单 */
const ATTACHMENT_ACCEPT = [
  'image/*',
  'video/*',
  'audio/*',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.txt',
  '.md',
  '.csv',
  '.tsv',
  '.json',
  '.xml',
  '.rtf',
  '.odt',
  '.ods',
  '.odp',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz'
].join(',');

// 常用表情
const emojis = [
  ['😀', '😃', '😄', '😁', '😆', '😅', '🤣', '😂'],
  ['🙂', '🙃', '😉', '😊', '😇', '🥰', '😍', '🤩'],
  ['😘', '😗', '😚', '😙', '🥲', '😋', '😛', '😜'],
  ['🤪', '😝', '🤑', '🤗', '🤭', '🤫', '🤔', '🤐'],
  ['🤨', '😐', '😑', '😶', '😏', '😒', '🙄', '😬'],
  ['😮', '😯', '😲', '😳', '🥺', '😦', '😧', '😨'],
  ['👍', '👎', '👏', '🙌', '🤝', '❤️', '🔥', '✨']
];

/** 快捷贴纸/礼物符号配置，展示名称通过 i18n key 渲染 */
const stickers = [
  { value: '🎁', labelKey: 'chat.composer.stickers.gift' },
  { value: '🎉', labelKey: 'chat.composer.stickers.party' },
  { value: '✨', labelKey: 'chat.composer.stickers.sparkles' },
  { value: '💡', labelKey: 'chat.composer.stickers.idea' },
  { value: '🚀', labelKey: 'chat.composer.stickers.rocket' },
  { value: '🍵', labelKey: 'chat.composer.stickers.tea' },
  { value: '✅', labelKey: 'chat.composer.stickers.done' },
  { value: '🙏', labelKey: 'chat.composer.stickers.thanks' }
];

// 计算是否可发送
const canSend = computed(() => {
  return (
    props.disabled !== true && !isSubmitting.value &&
    (message.value.trim().length > 0 ||
      attachments.value.length > 0)
  );
});

/** 输入框占位文案：优先外部显式传入，其次禁用原因，最后按频道名拼装默认提示 */
const inputPlaceholder = computed(() => {
  if (props.placeholder) return props.placeholder;
  if (props.disabled && props.disabledReason) {
    return props.disabledReason;
  }
  return t('chat.input.placeholder', {
    channel: props.channelName || t('chat.fallbackChannel')
  });
});

/** 提及弹窗候选成员：按用户名或昵称模糊过滤并限制前 8 条以控制弹窗高度 */
const filteredMembers = computed(() => {
  const query = mentionSearch.value.trim().toLowerCase();
  const members = props.members ?? [];
  if (!query) return members.slice(0, 8);
  return members
    .filter(
      member =>
        member.username.toLowerCase().includes(query) ||
        member.nickname.toLowerCase().includes(query)
    )
    .slice(0, 8);
});

/** 频道引用候选列表：仅保留文本与公告频道，按名称过滤并截断至 8 条 */
const filteredChannels = computed(() => {
  const query = channelSearch.value.trim().toLowerCase();
  const channels = (props.channels ?? []).filter(
    channel =>
      channel.type === 'text' ||
      channel.type === 'announcement'
  );
  if (!query) return channels.slice(0, 8);
  return channels
    .filter(channel =>
      channel.name.toLowerCase().includes(query)
    )
    .slice(0, 8);
});

/** 解析文本域真实 DOM 节点，抹平组件包装层与原生元素差异 */
const getTextareaElement = (): HTMLTextAreaElement | null => {
  const target = textareaRef.value;
  if (!target) return null;
  if (target instanceof HTMLTextAreaElement) return target;
  return target.$el ?? null;
};

/** 将焦点重新定位至消息输入域 */
const focusTextarea = () => {
  getTextareaElement()?.focus();
};

/**
 * 在当前光标或选区位置插入文本片段，并在 DOM 更新后将光标移至新插入内容末尾。
 * 若尚未挂载原生 textarea 引用，则退化为直接追加到草稿末尾。
 */
const insertText = (text: string) => {
  if (props.disabled) return;
  const textarea = getTextareaElement();
  if (!textarea) {
    message.value += text;
    return;
  }

  const start = textarea.selectionStart ?? message.value.length;
  const end = textarea.selectionEnd ?? message.value.length;
  message.value =
    message.value.slice(0, start) +
    text +
    message.value.slice(end);

  nextTick(() => {
    const nextPosition = start + text.length;
    textarea.focus();
    textarea.setSelectionRange(nextPosition, nextPosition);
  });
};

// 发送消息
/** 触发父级异步发送逻辑；仅当上游确认发送成功时清空草稿并释放附件预览，失败时保留内容方便重试 */
const handleSend = async () => {
  if (!canSend.value) return;
  isSubmitting.value = true;
  try {
    // 拷贝当前附件数组快照传入上游，避免后续清空影响进行中的上传引用
    const sent = await props.sendMessage(message.value.trim(), [...attachments.value]);
    if (sent) {
      message.value = '';
      attachments.value = [];
      attachmentError.value = '';
      releaseAttachmentPreviews();
    }
  } finally {
    isSubmitting.value = false;
  }

  nextTick(() => {
    focusTextarea();
  });
};

// 插入表情
const insertEmoji = (emoji: string) => {
  if (props.disabled) return;
  insertText(emoji);
  isEmojiPickerOpen.value = false;
  focusTextarea();
};

/** 插入 @username 提及并重置搜索词与弹窗状态 */
const insertMention = (member: ChatMember) => {
  if (props.disabled) return;
  insertText(`@${member.username} `);
  mentionSearch.value = '';
  isMentionPickerOpen.value = false;
};

/** 插入 #频道名 引用并重置搜索词与弹窗状态 */
const insertChannel = (channel: Channel) => {
  if (props.disabled) return;
  insertText(`#${channel.name} `);
  channelSearch.value = '';
  isChannelPickerOpen.value = false;
};

/** 插入快捷贴纸符号并关闭弹窗 */
const insertSticker = (sticker: string) => {
  if (props.disabled) return;
  insertText(`${sticker} `);
  isStickerPickerOpen.value = false;
};

// 处理键盘事件
/** Enter 直接发送消息，Shift+Enter 保留文本域默认换行行为 */
const handleKeydown = (e: KeyboardEvent) => {
  if (props.disabled) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void handleSend();
  }
};

// 处理输入
/** 根据草稿是否存在非空白字符通知父组件当前是否处于输入状态 */
const handleInput = (event: Event) => {
  if (props.disabled) return;
  const target = event.target as HTMLTextAreaElement | null;
  emit('typing', !!target?.value.trim());
};

// 处理文件选择
const openAttachmentPicker = () => {
  if (props.disabled) return;
  attachmentInputRef.value?.click();
};

const openImagePicker = () => {
  if (props.disabled) return;
  imageInputRef.value?.click();
};

/**
 * 统一处理通用附件与纯图片选择事件。
 * 先重置 input.value 确保重复选择同名文件仍可触发 change；再依次校验数量上限、单文件体积与非空字节。
 */
function selectAttachments(e: Event, imagesOnly = false) {
  const input = e.target as HTMLInputElement;
  const selected = Array.from(input.files ?? []);
  input.value = '';
  if (props.disabled || isSubmitting.value) return;

  const files = imagesOnly ? selected.filter(file => file.type.startsWith('image/')) : selected;
  if (attachments.value.length + files.length > MAX_ATTACHMENTS) {
    attachmentError.value = 'chat.composer.attachmentCount';
  } else if (files.some(file => file.size > MAX_ATTACHMENT_BYTES)) {
    attachmentError.value = 'chat.composer.attachmentSize';
  } else if (files.some(file => file.size === 0)) {
    attachmentError.value = 'chat.composer.attachmentEmpty';
  } else {
    attachmentError.value = '';
    attachments.value = [...attachments.value, ...files];
  }
}

const handleFileSelect = (event: Event) => selectAttachments(event);
const handleImageSelect = (event: Event) => selectAttachments(event, true);

// 移除附件
/** 移除指定索引的待发附件并立即回收其对应的 Blob 预览地址 */
const removeAttachment = (index: number) => {
  if (props.disabled || isSubmitting.value) return;
  const [file] = attachments.value.splice(index, 1);
  if (file) {
    const preview = attachmentPreviews.get(file);
    if (preview) URL.revokeObjectURL(preview);
    attachmentPreviews.delete(file);
  }
};

/** 批量回收当前全部图片附件的 ObjectURL 缓存 */
function releaseAttachmentPreviews() {
  for (const preview of attachmentPreviews.values()) URL.revokeObjectURL(preview);
  attachmentPreviews.clear();
}

onBeforeUnmount(releaseAttachmentPreviews);

// 获取文件预览
/** 为图片类附件惰性创建并缓存本地预览 URL，非图片附件返回 undefined */
const getFilePreview = (file: File): string | undefined => {
  if (!file.type.startsWith('image/')) return undefined;
  const existing = attachmentPreviews.get(file);
  if (existing) return existing;
  const preview = URL.createObjectURL(file);
  attachmentPreviews.set(file, preview);
  return preview;
};

/** 将文件字节数格式化为 B / KB / MB 可读标签 */
const formatFileSize = (size: number) => {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};

// 取消回复
const handleCancelReply = () => {
  emit('cancel-reply');
};

/** 当编辑器切换至禁用状态（如切入只读公告频道）时清空草稿、附件与全部悬浮选择器 */
watch(
  () => props.disabled,
  disabled => {
    if (!disabled) return;
    message.value = '';
    attachments.value = [];
    attachmentError.value = '';
    releaseAttachmentPreviews();
    mentionSearch.value = '';
    channelSearch.value = '';
    isEmojiPickerOpen.value = false;
    isMentionPickerOpen.value = false;
    isChannelPickerOpen.value = false;
    isStickerPickerOpen.value = false;
  }
);
</script>

<template>
  <div class="shrink-0 bg-transparent p-3 sm:p-4">
    <p v-if="attachmentError" role="alert" class="mb-2 text-xs text-destructive">
      {{ t(attachmentError) }}
    </p>
    <!-- 回复预览 -->
    <div
      v-if="replyTo"
      class="bento-tile mb-2 flex items-center gap-2 px-3.5 py-2 text-xs"
    >
      <Reply class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <div class="min-w-0 flex-1 truncate">
        <span class="text-muted-foreground">
          {{ t('chat.replyingTo') }}
        </span>
        <span class="font-medium text-foreground">
          {{ replyTo.author.nickname }}
        </span>
        <span class="text-muted-foreground">:</span>
        <span class="ml-1 text-muted-foreground">
          {{ replyTo.content }}
        </span>
      </div>
      <button
        type="button"
        class="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        :aria-label="t('common.cancel')"
        @click="handleCancelReply"
      >
        <X class="h-3.5 w-3.5" />
      </button>
    </div>

    <!-- 附件预览 -->
    <div
      v-if="attachments.length > 0"
      class="mb-2 flex flex-wrap gap-2"
    >
      <div
        v-for="(file, index) in attachments"
        :key="index"
        class="group/att relative"
      >
        <div
          v-if="file.type.startsWith('image/')"
          class="relative h-20 w-20 overflow-hidden rounded-lg border border-border/60"
        >
          <img
            :src="getFilePreview(file)"
            :alt="file.name"
            class="h-full w-full object-cover"
          />
          <button
            type="button"
            class="absolute -right-1.5 -top-1.5 inline-flex h-5 w-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-all hover:bg-destructive hover:text-destructive-foreground"
            :aria-label="t('common.cancel')"
            :disabled="disabled || isSubmitting"
            @click="removeAttachment(index)"
          >
            <X class="h-3 w-3" />
          </button>
        </div>

        <div
          v-else
          class="relative flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2 pr-8"
        >
          <div class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background">
            <FileText class="h-3.5 w-3.5 text-muted-foreground" />
          </div>
          <div class="min-w-0">
            <div class="max-w-[140px] truncate text-xs font-medium">
              {{ file.name }}
            </div>
            <div class="text-[10px] tabular-nums text-muted-foreground">
              {{ formatFileSize(file.size) }}
            </div>
          </div>
          <button
            type="button"
            class="absolute -right-1.5 -top-1.5 inline-flex h-5 w-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-all hover:bg-destructive hover:text-destructive-foreground"
            :aria-label="t('common.cancel')"
            :disabled="disabled || isSubmitting"
            @click="removeAttachment(index)"
          >
            <X class="h-3 w-3" />
          </button>
        </div>
      </div>
    </div>

    <!-- 输入卡片 -->
    <div
      class="liquid-glass-island flex flex-col rounded-[26px] px-3 py-2 transition-all focus-within:ring-2 focus-within:ring-ring/30"
      :class="{ 'opacity-60': disabled }"
    >
      <!-- 文本区 -->
      <Textarea
        ref="textareaRef"
        v-model="message"
        :placeholder="inputPlaceholder"
        :disabled="disabled"
        class="max-h-32 min-h-[2.4rem] resize-none border-0 bg-transparent px-3 py-2 text-sm leading-5 shadow-none focus-visible:ring-0"
        rows="1"
        @keydown="handleKeydown"
        @input="handleInput"
      />

      <!-- 工具栏 -->
      <div class="flex items-center gap-1 px-1 pb-1">
        <input
          ref="attachmentInputRef"
          type="file"
          multiple
          class="hidden"
          :accept="ATTACHMENT_ACCEPT"
          :disabled="disabled"
          @change="handleFileSelect"
        />
        <input
          ref="imageInputRef"
          type="file"
          accept="image/*"
          multiple
          class="hidden"
          :disabled="disabled"
          @change="handleImageSelect"
        />
        <TooltipProvider>
          <!-- 上传附件 -->
          <Tooltip>
            <TooltipTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="size-8 text-muted-foreground hover:text-foreground"
                type="button"
                :disabled="disabled"
                :aria-label="t('chat.actions.uploadAttachment')"
                @click="openAttachmentPicker"
              >
                <Paperclip class="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">
              <p>{{ t('chat.actions.uploadAttachment') }}</p>
            </TooltipContent>
          </Tooltip>

          <!-- 上传图片 -->
          <Tooltip>
            <TooltipTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="size-8 text-muted-foreground hover:text-foreground"
                type="button"
                :disabled="disabled"
                :aria-label="t('chat.actions.uploadImage')"
                @click="openImagePicker"
              >
                <ImageIcon class="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">
              <p>{{ t('chat.actions.uploadImage') }}</p>
            </TooltipContent>
          </Tooltip>

          <!-- 表情 -->
          <Popover v-model:open="isEmojiPickerOpen">
            <PopoverTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"
                type="button"
                :title="t('chat.actions.emoji')"
                :aria-label="t('chat.actions.emoji')"
                :disabled="disabled"
              >
                <Smile class="h-4 w-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              class="w-auto p-2"
              side="top"
              align="start"
            >
              <div class="grid gap-0.5">
                <div
                  v-for="(row, rowIndex) in emojis"
                  :key="rowIndex"
                  class="flex gap-0.5"
                >
                  <button
                    v-for="emoji in row"
                    :key="emoji"
                    type="button"
                    class="inline-flex h-8 w-8 items-center justify-center rounded-md text-lg transition-colors hover:bg-accent"
                    :disabled="disabled"
                    @click="insertEmoji(emoji)"
                  >
                    {{ emoji }}
                  </button>
                </div>
              </div>
            </PopoverContent>
          </Popover>

          <!-- 提及用户 -->
          <Popover v-model:open="isMentionPickerOpen">
            <PopoverTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"
                type="button"
                :title="t('chat.actions.mentionUser')"
                :aria-label="t('chat.actions.mentionUser')"
                :disabled="disabled"
              >
                <AtSign class="h-4 w-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              class="w-[min(18rem,calc(100vw-1rem))] p-2"
              side="top"
              align="start"
            >
              <div class="space-y-2">
                <Input
                  v-model="mentionSearch"
                  :placeholder="t('chat.composer.searchMembers')"
                  class="h-8 shadow-xs"
                  :disabled="disabled"
                />
                <ScrollArea class="h-64">
                  <div class="space-y-px">
                    <button
                      v-for="member in filteredMembers"
                      :key="member.id"
                      type="button"
                      class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent disabled:opacity-50"
                      :disabled="disabled"
                      @click="insertMention(member)"
                    >
                      <Avatar class="h-7 w-7 ring-1 ring-border">
                        <AvatarImage
                          :src="member.avatar"
                          :alt="member.nickname"
                        />
                        <AvatarFallback class="text-[10px]">
                          {{ member.nickname.slice(0, 2) }}
                        </AvatarFallback>
                      </Avatar>
                      <span class="min-w-0 flex-1">
                        <span class="block truncate text-sm font-medium">
                          {{ member.nickname }}
                        </span>
                        <span class="block truncate text-xs text-muted-foreground">
                          @{{ member.username }}
                        </span>
                      </span>
                    </button>
                    <div
                      v-if="filteredMembers.length === 0"
                      class="px-2 py-6 text-center text-xs text-muted-foreground"
                    >
                      {{ t('chat.composer.noMembers') }}
                    </div>
                  </div>
                </ScrollArea>
              </div>
            </PopoverContent>
          </Popover>

          <!-- 频道链接 -->
          <Popover v-model:open="isChannelPickerOpen">
            <PopoverTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"
                type="button"
                :title="t('chat.actions.quoteChannel')"
                :aria-label="t('chat.actions.quoteChannel')"
                :disabled="disabled"
              >
                <Hash class="h-4 w-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              class="w-[min(16rem,calc(100vw-1rem))] p-2"
              side="top"
              align="start"
            >
              <div class="space-y-2">
                <Input
                  v-model="channelSearch"
                  :placeholder="t('chat.composer.searchChannels')"
                  class="h-8 shadow-xs"
                  :disabled="disabled"
                />
                <ScrollArea class="h-64">
                  <div class="space-y-px">
                    <button
                      v-for="channel in filteredChannels"
                      :key="channel.id"
                      type="button"
                      class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent disabled:opacity-50"
                      :disabled="disabled"
                      @click="insertChannel(channel)"
                    >
                      <Hash class="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span class="truncate text-sm">
                        {{ channel.name }}
                      </span>
                    </button>
                    <div
                      v-if="filteredChannels.length === 0"
                      class="px-2 py-6 text-center text-xs text-muted-foreground"
                    >
                      {{ t('chat.composer.noChannels') }}
                    </div>
                  </div>
                </ScrollArea>
              </div>
            </PopoverContent>
          </Popover>

          <!-- 礼物/贴纸 -->
          <Popover v-model:open="isStickerPickerOpen">
            <PopoverTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"
                type="button"
                :title="t('chat.actions.sendSticker')"
                :aria-label="t('chat.actions.sendSticker')"
                :disabled="disabled"
              >
                <Gift class="h-4 w-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              class="w-56 p-2"
              side="top"
              align="start"
            >
              <div class="grid grid-cols-4 gap-1">
                <button
                  v-for="sticker in stickers"
                  :key="sticker.value"
                  type="button"
                  class="flex h-12 flex-col items-center justify-center gap-0.5 rounded-md p-1 transition-colors hover:bg-accent disabled:opacity-50"
                  :disabled="disabled"
                  @click="insertSticker(sticker.value)"
                >
                  <span class="text-lg leading-none">{{ sticker.value }}</span>
                  <span class="text-[10px] leading-none text-muted-foreground">
                    {{ t(sticker.labelKey) }}
                  </span>
                </button>
              </div>
            </PopoverContent>
          </Popover>
        </TooltipProvider>

        <!-- 发送按钮 -->
        <div class="ml-auto flex items-center">
          <AppSendButton
            icon-only
            :aria-label="t('chat.actions.sendMessage')"
            :disabled="!canSend || disabled"
            class="size-9"
            @click="handleSend"
          />
        </div>
      </div>
    </div>
  </div>
</template>
