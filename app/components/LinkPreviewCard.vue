<!--
  外链摘要预览卡片组件（LinkPreviewCard）
  职责：从帖子纯文本或 Markdown 中提取首个可预览 URL，在组件滚动进入视口且用户已登录时懒加载后端 OpenGraph 预览元数据并渲染外链卡片。
  上游/下游：被帖子与群帖卡片嵌入；调用 v2GetLinkPreview 抓取摘要，并订阅 authQueueFor 响应登录身份变更。
  关键不变量：通过 IntersectionObserver 懒触发请求减少首屏并发；通过 contentRevision 与 auth.revision 比对及 AbortController 清理，杜绝账号切换后的旧内容越权请求与响应串位；请求失败静默降级不阻塞主贴阅读。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { ArrowUpRight } from 'lucide-vue-next';
import { v2GetLinkPreview } from '@/api/v2/link-preview';
import type { V2LinkPreview } from '@/api/v2/link-preview';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import { firstPreviewUrl } from '@/utils/link-preview';
import { firstMarkdownPreviewUrl } from '@/utils/render-post-markdown';

const props = defineProps<{ text?: string; markdown?: string | null }>();
// 优先按 Markdown 语法解析首个外链，未提供 Markdown 时退回纯文本提取
const url = computed(() => props.markdown ? firstMarkdownPreviewUrl(props.markdown) : firstPreviewUrl(props.text ?? ''));
const app = useNuxtApp();
const account = usePreferenceStore();
const auth = authQueueFor(app);
const target = ref<HTMLElement | null>(null);
// 记录已进入视口并触发曝光的 URL，确保链接变更后需重新曝光才会发起抓取
const seen = ref<string | null>(null);
const revision = ref(auth.revision);
// 记录当前传入文本/Markdown 所绑定的认证修订号，用于拦截账号切换后旧内容触发的新抓取
const contentRevision = ref(auth.revision);
const changing = ref(auth.isIdentityChanging);
const preview = shallowRef<V2LinkPreview | null>(null);

// 客户端挂载后通过 IntersectionObserver 实现视口懒加载；不支持 Observer 的环境直接视为已曝光
onMounted(() => {
  watch([target, url], ([element, current], _, onCleanup) => {
    if (!element || !current) return;
    if (typeof IntersectionObserver === 'undefined') { seen.value = current; return; }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      seen.value = current;
      observer.disconnect();
    });
    observer.observe(element);
    onCleanup(() => observer.disconnect());
  }, { immediate: true, flush: 'post' });
});

// 订阅客户端认证队列：在身份切换中或切换后同步刷新修订号，触发下方 watch 立即中止并清空旧预览
const unsubscribe = import.meta.client ? auth.subscribe(() => {
  changing.value = auth.isIdentityChanging;
  revision.value = auth.revision;
}) : undefined;
onBeforeUnmount(() => unsubscribe?.());

// 同步标记内容所属的身份修订号（flush: 'sync' 确保先于抓取 watch 生效）
watch([() => props.text, () => props.markdown], () => { contentRevision.value = auth.revision; }, { flush: 'sync' });
// 综合校验链接曝光、登录态与身份修订一致性后发起预览抓取，并在依赖变化时中止在途请求；失败静默忽略
watch([url, seen, () => account.isLoggedIn, revision, changing, contentRevision], ([current, visible, loggedIn], _, onCleanup) => {
  preview.value = null;
  if (!current || current !== visible || !loggedIn || auth.isIdentityChanging || contentRevision.value !== auth.revision) return;
  const request = new AbortController();
  const identity = auth.revision;
  onCleanup(() => request.abort());
  void app.runWithContext(() => v2GetLinkPreview(current, request.signal)).then(result => {
    if (!request.signal.aborted && auth.revision === identity) preview.value = result;
  }).catch(() => {});
}, { flush: 'sync' });
</script>

<template>
  <!-- 预览未就绪前以 1px 占位节点供 IntersectionObserver 监测可见性，点击卡片时阻止冒泡避免触发外层帖子跳转 -->
  <div v-if="url && account.isLoggedIn" ref="target" :class="preview ? 'mt-2' : 'h-px'">
    <a
      v-if="preview" :href="preview.url" target="_blank" rel="noopener noreferrer"
      class="bento-tile group/link-preview flex min-w-0 items-start gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      @click.stop>
      <span class="min-w-0 flex-1">
        <span class="block truncate text-xs text-muted-foreground">{{ preview.site_name }}</span>
        <span class="block break-words text-sm font-medium leading-snug text-foreground">{{ preview.title }}</span>
        <span v-if="preview.description" class="mt-0.5 block line-clamp-2 break-words text-xs text-muted-foreground">
          {{ preview.description }}
        </span>
      </span>
      <ArrowUpRight aria-hidden="true" class="mt-0.5 size-4 shrink-0 text-muted-foreground group-hover/link-preview:text-foreground" />
    </a>
  </div>
</template>
