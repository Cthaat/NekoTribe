<!--
  帖子正文富文本解析渲染组件（TweetContent）：
  将纯文本帖子拆分为普通文本、@用户提及（支持 `@[uid:username]` 结构化格式与 `@username` 纯文本格式）、
  #话题标签与 http(s) 外部链接四类片段，并在点击时通过路由跳转或安全新标签页打开，阻止事件冒泡至父级帖子卡片。
-->
<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';

const props = defineProps<{
  content: string;
}>();

const router = useRouter();
const localePath = useLocalePath();

/** 正文词法切分后的单个渲染片段 */
interface ContentSegment {
  type: 'text' | 'mention' | 'hashtag' | 'url';
  content: string;
  link?: string;
}

/**
 * 线性扫描正文并按优先级依次匹配结构化提及 `@[id:name]`、普通 `@name`、
 * `#标签` 与 `http(s)://` 链接，保持原始换行与未命中片段完整输出。
 */
const parsedContent = computed<ContentSegment[]>(() => {
  const segments: ContentSegment[] = [];
  const content = props.content || '';

  // 捕获组顺序：[1]结构化提及([2]uid,[3]username) | [4]普通提及 | [5]话题标签 | [6]URL
  const pattern =
    /(@\[(\d+):([\p{L}\p{N}_-]+)\])|(@[\p{L}\p{N}_-]+)|(#[\p{L}\p{N}_]+)|(https?:\/\/[^\s]+)/gu;

  let lastIndex = 0;
  let match;

  while ((match = pattern.exec(content)) !== null) {
    // 补齐当前命中位置之前的纯文本片段
    if (match.index > lastIndex) {
      segments.push({
        type: 'text',
        content: content.substring(lastIndex, match.index)
      });
    }

    if (match[1]) {
      // 结构化提及携带精确 userId，直接跳转至用户主页资料路由
      const userId = match[2];
      const username = match[3];
      segments.push({
        type: 'mention',
        content: `@${username}`,
        link: localePath(`/user/${userId}/profile`)
      });
    } else if (match[4]) {
      // 普通 @username 跳转至用户名路由
      const username = match[4].substring(1);
      segments.push({
        type: 'mention',
        content: match[4],
        link: localePath(`/user/${username}`)
      });
    } else if (match[5]) {
      // 非空标签跳转标签聚合页，异常空标签兜底跳转搜索页
      const tag = match[5].slice(1).trim();
      segments.push({
        type: 'hashtag',
        content: match[5],
        link: tag
          ? localePath(`/tags/${encodeURIComponent(tag)}`)
          : localePath(`/tweet/search/${encodeURIComponent(match[5])}`)
      });
    } else if (match[6]) {
      segments.push({
        type: 'url',
        content: match[6],
        link: match[6]
      });
    }

    lastIndex = pattern.lastIndex;
  }

  // 补齐末尾剩余纯文本
  if (lastIndex < content.length) {
    segments.push({
      type: 'text',
      content: content.substring(lastIndex)
    });
  }

  return segments;
});

/** 处理可点击片段跳转：外部 URL 以 noopener/noreferrer 打开新窗口，站内实体走 Vue Router */
function handleClick(segment: ContentSegment): void {
  if (!segment.link) return;

  if (segment.type === 'url') {
    window.open(segment.link, '_blank', 'noopener,noreferrer');
  } else {
    router.push(segment.link);
  }
}
</script>

<template>
  <span class="whitespace-pre-wrap break-words text-foreground">
    <template
      v-for="(segment, index) in parsedContent"
      :key="index"
    >
      <span v-if="segment.type === 'text'">{{
        segment.content
      }}</span>

      <span
        v-else-if="segment.type === 'mention'"
        class="cursor-pointer font-medium text-sky-600 underline-offset-2 transition-colors hover:text-sky-500 hover:underline dark:text-sky-400 dark:hover:text-sky-300"
        @click.stop="handleClick(segment)"
      >
        {{ segment.content }}
      </span>

      <span
        v-else-if="segment.type === 'hashtag'"
        class="cursor-pointer font-medium text-sky-600 underline-offset-2 transition-colors hover:text-sky-500 hover:underline dark:text-sky-400 dark:hover:text-sky-300"
        @click.stop="handleClick(segment)"
      >
        {{ segment.content }}
      </span>

      <span
        v-else-if="segment.type === 'url'"
        class="cursor-pointer break-all text-sky-600 underline-offset-2 transition-colors hover:text-sky-500 hover:underline dark:text-sky-400 dark:hover:text-sky-300"
        @click.stop="handleClick(segment)"
      >
        {{ segment.content }}
      </span>
    </template>
  </span>
</template>
