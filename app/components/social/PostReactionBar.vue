<script setup lang="ts">
import { computed } from 'vue';

const labels = { '👍': '赞同', '❤️': '喜欢', '😂': '好笑', '😮': '惊讶', '😢': '难过', '🎉': '庆祝' } as const;
type Emoji = keyof typeof labels;
const props = defineProps<{
  enabled?: boolean;
  viewerId: number;
  postId: number;
  summary: {
    viewer_id: number;
    post_id: number;
    reactions: readonly { emoji: string; count: number; reacted_by_me: boolean }[];
  } | null;
  busy?: boolean;
}>();
const emit = defineEmits<{
  change: [intent: { viewerId: number; postId: number; emoji: Emoji; present: boolean }];
}>();

// Controlled by the last verified receipt. Never carry optimistic counts across accounts.
const choices = computed(() => {
  const { summary, viewerId, postId } = props;
  if (!props.enabled || viewerId <= 0 || postId <= 0 || summary?.viewer_id !== viewerId ||
      summary.post_id !== postId || summary.reactions.length !== Object.keys(labels).length) return [];
  const mine = summary.reactions.filter(item => item.reacted_by_me).length;
  const seen = new Set<string>();
  const result = [];
  for (const item of summary.reactions) {
    if (!Object.hasOwn(labels, item.emoji) || seen.has(item.emoji) || mine > 3 ||
        typeof item.reacted_by_me !== 'boolean' || !Number.isSafeInteger(item.count) ||
        item.count < (item.reacted_by_me ? 1 : 0)) return [];
    seen.add(item.emoji);
    const emoji = item.emoji as Emoji;
    const pressed = item.reacted_by_me;
    const limited = !pressed && mine === 3;
    const change = () => {
      if (props.enabled && !props.busy && !limited && props.summary === summary &&
          viewerId === props.viewerId && postId === props.postId && pressed === item.reacted_by_me) {
        emit('change', { viewerId, postId, emoji, present: !pressed });
      }
    };
    result.push({ emoji, pressed, limited, count: item.count, change });
  }
  return result;
});
</script>

<template>
  <div
    v-if="choices.length"
    :key="viewerId + ':' + postId"
    role="group"
    aria-label="帖子回应，最多选择三种"
    :aria-busy="!!busy"
    class="flex flex-wrap items-center gap-2"
  >
    <button
      v-for="item in choices"
      :key="item.emoji"
      type="button"
      :aria-label="labels[item.emoji] + '，' + item.count + ' 人回应'"
      :aria-pressed="item.pressed"
      :disabled="busy || item.limited"
      class="pressable inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-md border bg-background px-2 text-sm tabular-nums hover:bg-muted aria-pressed:border-foreground aria-pressed:bg-muted aria-pressed:font-semibold disabled:opacity-50 motion-reduce:transition-none"
      @click.stop="item.change"
    >
      <span aria-hidden="true">{{ item.emoji }}</span>
      <span v-if="item.count">{{ item.count }}</span>
      <span v-if="item.pressed" aria-hidden="true">✓</span>
    </button>
    <span v-if="choices.some(item => item.limited)" role="status" class="text-xs text-muted-foreground">
      已选三种，取消一项后可更换
    </span>
  </div>
</template>
