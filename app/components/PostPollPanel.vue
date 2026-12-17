<!--
  帖子投票展示与交互面板：负责渲染投票选项、实时得票占比与总票数，并处理用户单选/多选投票提交。
  结合 Page Visibility API 与 IntersectionObserver，仅在页面处于前台且面板进入视口且投票未结束时按策略轮询刷新，
  并通过 AbortController、authRevision 与帖子/群组/投票 ID 校验防止跨账号或列表复用造成的响应错乱。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { Button } from '@/components/ui/button';
import AnimatedNumber from '@/components/motion/AnimatedNumber.vue';
import { usePreferenceStore } from '@/stores/user';
import { v2GetPostPoll, v2VotePostPoll } from '@/api/v2/post-polls';
import type { V2PostPoll } from '@/types/v2';
import policy from '../../specifications/requirements/post-polls.json';

const props = defineProps<{ poll: V2PostPoll; postId: number; groupId?: number; canVote: boolean }>();
const { t, locale } = useAppLocale();
const app = useNuxtApp();
const preferences = usePreferenceStore();
// 本地维护的投票快照（shallowRef 减少深层响应式开销），在接口返回或切换账号时更新
const poll = shallowRef<V2PostPoll | null>(props.poll);
const panel = ref<HTMLElement | null>(null);
// 视口可见性与页面前台状态，用于控制低耗轮询启停
const intersecting = ref(false);
const foreground = ref(false);
const selected = ref<number[]>([]);
const busy = ref(false);
// 当服务端返回 404 或无权查看（401/403）时隐藏整个投票面板
const missing = ref(false);
const voteFailed = ref(false);
let request: AbortController | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let observer: IntersectionObserver | undefined;

// 仅当投票存在、未截止、当前用户未投过票且具备投票权限时允许选择选项
const canChoose = computed(() => !!poll.value && !poll.value.closed && !poll.value.my_option_ids.length && props.canVote);
// 满足前台可见、进入视口、投票未关闭且未被标记缺失时启用定时轮询
const shouldRefresh = computed(() => foreground.value && intersecting.value && !poll.value?.closed && !missing.value);
const formattedCutoff = computed(() => poll.value ? new Date(poll.value.closes_at).toLocaleString(locale.value, {
  dateStyle:'short',timeStyle:'short',
}) : '');

/** 同步浏览器标签页前台可见性状态。 */
function updateForeground() { foreground.value = document.visibilityState === 'visible'; }

/** 切换选项选中状态：多选模式下支持叠加/反选，单选模式下互斥替换。 */
function select(id: number) {
  if (!canChoose.value || busy.value) return;
  selected.value = selected.value.includes(id) ? selected.value.filter(item=>item!==id) :
    poll.value?.multiple ? [...selected.value,id] : [id];
}

/**
 * 拉取最新投票状态（choices 缺省）或提交投票（choices 非空）。
 * 投票提交优先于后台轮询：若已有轮询在途会被中止，但投票进行中不会再被新请求抢占。
 */
async function update(choices?: number[]) {
  if (request && (!choices || busy.value)) return;
  request?.abort();
  const controller = new AbortController();
  request = controller;
  const revision = preferences.authRevision();
  const postId = props.postId;
  const groupId = props.groupId;
  const expected = props.poll.poll_id;
  // 校验异步返回时组件仍绑定同一认证态、帖子、群组与投票 ID
  const current = () => request === controller && preferences.isAuthCurrent(revision) &&
    props.postId === postId && props.groupId === groupId && props.poll.poll_id === expected;
  if (choices) { busy.value = true; voteFailed.value = false; }
  try {
    const result = await app.runWithContext(() => choices
      ? v2VotePostPoll(postId,groupId,expected,choices,controller.signal)
      : v2GetPostPoll(postId,groupId,expected,controller.signal));
    if (current()) { poll.value = result; missing.value = false; }
  } catch (error) {
    if (!current()) return;
    if (choices) voteFailed.value = true;
    const status = error && typeof error === 'object' && 'statusCode' in error ? error.statusCode : null;
    // 投票不存在（404）或刷新时无权访问（401/403）则置空并隐藏面板，停止后续无效轮询
    if (status === 404 || (!choices && (status === 401 || status === 403))) {
      poll.value = null;
      missing.value = true;
    }
  } finally {
    if (request === controller) { request = undefined; busy.value = false; }
  }
}

/** 中止在途请求并清空本地选择与错误状态。 */
function resetRequest() {
  request?.abort();
  request = undefined;
  busy.value = false;
  selected.value = [];
  missing.value = voteFailed.value = false;
}

// 绑定的帖子、群组或投票 ID 切换时重置请求并载入新 props 快照
watch([() => props.postId, () => props.groupId, () => props.poll.poll_id], () => { resetRequest(); poll.value = props.poll; });
// 父级推送最新投票数据时仅在无在途请求且未标记缺失时同步，避免覆盖刚提交的结果
watch(() => props.poll, latest => { if (!missing.value && !request) poll.value = latest; });
// 账号或会话切换时同步清空用户维度状态（如 my_option_ids），并在可见时重新拉取新身份视角
watch([() => preferences.preferences.user.id, () => preferences.preferences.authSession?.sessionId], () => {
  resetRequest();
  poll.value = null;
  if (shouldRefresh.value) void update();
}, {flush:'sync'});
// 根据可见性与关闭状态动态启停轮询定时器；切换账号置空后若再次可见则立即补拉一次
watch(shouldRefresh, active => {
  clearInterval(timer);
  timer = active ? setInterval(() => { void update(); },policy.refresh_interval_ms) : undefined;
  if (active && poll.value === null) void update();
});

onMounted(() => {
  updateForeground();
  document.addEventListener('visibilitychange',updateForeground);
  if (typeof IntersectionObserver === 'undefined') return;
  observer = new IntersectionObserver(([entry])=>{ intersecting.value = !!entry?.isIntersecting; });
  if (panel.value) observer.observe(panel.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  document.removeEventListener('visibilitychange',updateForeground);
  clearInterval(timer);
  resetRequest();
});
</script>

<template>
  <section ref="panel" v-show="!missing"
    :class="poll ? 'bento-tile space-y-2.5 p-3.5' : 'h-px'" @click.stop>
    <template v-if="poll">
      <!-- 投票模式（单/多选）与截止状态头部 -->
      <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <p class="text-sm font-semibold">{{ t(poll.multiple ? 'post.poll.multiple' : 'post.poll.single') }}</p>
        <p class="text-xs text-muted-foreground">
          {{ poll.closed ? t('post.poll.closed') : t('post.poll.until', {time:formattedCutoff}) }}
        </p>
      </div>
      <!-- 选项列表：可投时渲染交互按钮，已投或截止时渲染只读结果条，并兼顾无障碍 progress 与高对比度模式 -->
      <div v-for="option in poll.options" :key="option.option_id" class="space-y-1">
        <button v-if="canChoose" type="button" :aria-pressed="selected.includes(option.option_id)" :disabled="busy"
          class="flex w-full items-center justify-between gap-2 rounded-[12px] border border-transparent bg-card px-3 py-2 text-left text-sm transition-colors hover:bg-accent"
          :class="{ 'border-primary text-primary':selected.includes(option.option_id) }" @click="select(option.option_id)">
          <span class="break-words">{{ option.text }}</span>
          <span class="shrink-0 text-xs tabular-nums"><AnimatedNumber :value="option.percent" />%</span>
        </button>
        <div v-else class="flex items-center justify-between gap-2 text-sm" :class="{ 'font-medium text-primary':poll.my_option_ids.includes(option.option_id) }">
          <span class="break-words">{{ option.text }}</span>
          <span class="shrink-0 text-xs tabular-nums"><AnimatedNumber :value="option.percent" />%</span>
        </div>
        <div class="flex items-center gap-2">
          <div class="relative h-1.5 min-w-0 flex-1">
            <progress :value="option.percent" max="100" :aria-label="option.text"
              class="absolute inset-0 size-full opacity-0 forced-colors:opacity-100" />
            <div aria-hidden="true" class="h-full overflow-hidden rounded-full bg-muted forced-colors:hidden">
              <div class="h-full origin-left rounded-full bg-primary rtl:origin-right motion-safe:transition-transform motion-safe:duration-200"
                :style="{ transform: `scaleX(${option.percent / 100})` }" />
            </div>
          </div>
          <span class="text-xs tabular-nums text-muted-foreground">{{ t('post.poll.votes', {count:option.votes_count}) }}</span>
        </div>
      </div>
      <!-- 总票数统计与投票提交按钮 -->
      <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span class="text-xs text-muted-foreground">{{ t('post.poll.ballots', {count:poll.total_ballots}) }}<template v-if="poll.my_option_ids.length"> · {{ t('post.poll.voted') }}</template></span>
        <Button v-if="canChoose" type="button" size="sm" :disabled="busy || !selected.length" @click="update([...selected])">{{ t('post.poll.vote') }}</Button>
      </div>
      <p v-if="voteFailed" class="text-xs text-destructive" role="alert">{{ t('post.poll.voteFailed') }}</p>
    </template>
  </section>
</template>
