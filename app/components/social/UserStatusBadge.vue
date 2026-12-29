<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';

const props = defineProps<{
  enabled?: boolean;
  viewerId: number;
  userId: number;
  profile: {
    viewer_id: number;
    user_id: number;
    status: { emoji: string; text: string; expiresAt: string } | null;
  } | null;
  busy?: boolean;
}>();
const emit = defineEmits<{ edit: [userId: number]; clear: [userId: number] }>();
const current = computed(() => props.enabled && props.viewerId > 0 &&
  props.profile?.viewer_id === props.viewerId && props.profile.user_id === props.userId
  ? props.profile : null);
const owner = computed(() => !!current.value && props.viewerId === props.userId);
const now = ref(Date.now());
const expires = computed(() => Date.parse(current.value?.status?.expiresAt ?? ''));
const visible = computed(() => expires.value > now.value ? current.value?.status : null);

onMounted(() => {
  watch([current, expires], (_, __, cleanup) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      now.value = Date.now();
      const remaining = expires.value - now.value;
      if (remaining > 0) timer = setTimeout(update, Math.min(remaining, 86_400_000));
    };
    update();
    if (!timer) return;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', update);
    cleanup(() => {
      clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', update);
    });
  }, { immediate: true, flush: 'sync' });
});

const actions = computed(() => {
  const profile = current.value;
  const { userId } = props;
  const editable = () => profile === current.value && props.userId === userId && owner.value && !props.busy;
  return {
    edit: () => { if (editable()) emit('edit', props.userId); },
    clear: () => { if (editable() && visible.value) emit('clear', props.userId); }
  };
});
</script>

<template>
  <div
    v-if="current && (visible || owner)"
    :key="viewerId + ':' + userId"
    role="group"
    aria-label="个人状态"
    :aria-busy="!!busy"
    class="flex min-w-0 flex-wrap items-center gap-2 text-sm"
  >
    <span v-if="visible" role="status" class="inline-flex min-w-0 items-center gap-2 rounded-md bg-muted px-3 py-2">
      <span aria-hidden="true">{{ visible.emoji }}</span>
      <bdi class="min-w-0 break-words">{{ visible.text }}</bdi>
      <time :datetime="visible.expiresAt" class="shrink-0 text-xs tabular-nums text-muted-foreground">
        {{ visible.expiresAt.slice(11, 16) }} UTC 到期
      </time>
    </span>
    <template v-if="owner">
      <button
        type="button"
        class="pressable min-h-11 rounded-md px-2 font-medium hover:bg-muted disabled:opacity-50 motion-reduce:transition-none"
        :disabled="busy"
        :onClick="actions.edit"
      >{{ visible ? '编辑状态' : '设置状态' }}</button>
      <button
        v-if="visible"
        type="button"
        class="pressable min-h-11 rounded-md px-2 text-muted-foreground hover:bg-muted disabled:opacity-50 motion-reduce:transition-none"
        :disabled="busy"
        :onClick="actions.clear"
      >清除状态</button>
    </template>
  </div>
</template>
