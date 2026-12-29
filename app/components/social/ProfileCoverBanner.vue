<script setup lang="ts">
import { computed, ref, watch } from 'vue';

const props = defineProps<{
  enabled?: boolean;
  viewerId: number;
  userId: number;
  profile: { viewer_id: number; user_id: number; cover_url: string | null } | null;
  busy?: boolean;
}>();
const emit = defineEmits<{
  choose: [userId: number];
  remove: [userId: number];
}>();

const current = computed(() => props.enabled && props.viewerId > 0 &&
  props.profile?.viewer_id === props.viewerId && props.profile.user_id === props.userId
  ? props.profile : null);
const owner = computed(() => !!current.value && props.viewerId === props.userId);
const failed = ref(false);
const image = computed(() => {
  const url = current.value?.cover_url;
  if (!url || url.length > 509 || /[\r\n]/.test(url)) return null;
  const match = /^\/storage\/posts\/(?:images\/(\d+)\/\d{4}\/\d\d\/[a-f0-9-]{36}\.(?:jpe?g|webp|png|avif)|b13\/v1\/(\d+)\/\d+\/[a-f0-9-]{36}\/original)$/.exec(url);
  return match && (match[1] ?? match[2]) === String(props.userId) ? url : null;
});
watch([current, image], () => { failed.value = false; }, { flush: 'sync' });

// Capture this binding so a late image event or detached control cannot act on another profile.
const actions = computed(() => {
  const profile = current.value;
  const url = image.value;
  const { viewerId, userId } = props;
  const valid = () => profile && current.value === profile && image.value === url &&
    props.viewerId === viewerId && props.userId === userId;
  return {
    unavailable: () => { if (valid()) failed.value = true; },
    choose: () => { if (valid() && owner.value && !props.busy) emit('choose', props.userId); },
    remove: () => { if (valid() && url && owner.value && !props.busy) emit('remove', props.userId); }
  };
});
</script>

<template>
  <section
    v-if="current && (owner || image)"
    :key="viewerId + ':' + userId"
    aria-label="个人主页封面"
    :aria-busy="!!busy"
    class="min-w-0 space-y-2"
  >
    <div class="flex aspect-[3/1] items-center justify-center overflow-hidden rounded-lg bg-muted text-sm text-muted-foreground">
      <img
        v-if="image && !failed"
        :key="image"
        :src="image"
        alt="个人主页封面"
        class="size-full object-cover"
        decoding="async"
        referrerpolicy="no-referrer"
        :onError="actions.unavailable"
      >
      <span v-else role="status">{{ failed ? '封面暂时无法显示' : '尚未设置封面' }}</span>
    </div>
    <div v-if="owner" class="flex flex-wrap justify-end gap-2">
      <button
        type="button"
        class="pressable min-h-11 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 motion-reduce:transition-none"
        :disabled="busy"
        :onClick="actions.choose"
      >{{ image ? '更换封面' : '添加封面' }}</button>
      <button
        v-if="image"
        type="button"
        class="pressable min-h-11 rounded-md px-3 text-sm text-muted-foreground hover:bg-muted disabled:opacity-50 motion-reduce:transition-none"
        :disabled="busy"
        :onClick="actions.remove"
      >移除封面</button>
    </div>
  </section>
</template>
