<!--
  私密媒体附件下载按钮组件：通过鉴权接口安全下载受访问控制的二进制附件并支持中途取消。
  优先使用浏览器 File System Access API 流式写入本地文件，不支持时回退至 Blob 对象链接触发下载；
  全程强制禁用缓存、禁止重定向并校验响应为 application/octet-stream，且在切换登录态或媒体 ID 时立即中止下载。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Download, Loader2 } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { apiFetch } from '@/composables/useApi';
import { authQueueFor } from '@/services/auth-request-queue';
import { privateMediaContentPath } from '@/utils/private-media';
import { browserSaveFilePicker, savePrivateStream } from '@/utils/private-media-save';

const props = defineProps<{ mediaId: number; fileName: string }>();
const { t } = useAppLocale();
const app = useNuxtApp();
// 绑定全局认证队列以监听身份切换并中止未完成下载
const auth = authQueueFor(app);
const busy = ref(false);
let active: AbortController | null = null;
let unsubscribe: (() => void) | undefined;

/** 中止当前下载任务并恢复按钮空闲状态。 */
function cancelDownload() {
  active?.abort();
  active = null;
  busy.value = false;
}

/**
 * 启动私密附件下载流程：
 * 1. 清洗文件名中的非法路径字符，避免跨平台保存异常；
 * 2. 优先走流式文件选择器保存大文件，否则降级为 Blob + 临时 <a> 下载；
 * 3. 通过 revision 与 active 校验防止身份切换后误触发保存或错误提示。
 */
async function download() {
  const path = privateMediaContentPath(props.mediaId);
  if (!path || busy.value || auth.isIdentityChanging) return;
  const job = new AbortController();
  const revision = auth.revision;
  // 过滤文件系统非法字符及末尾点号/空格，空名时回退到含 mediaId 的默认名称
  const safeName = props.fileName.replace(/[<>:"\\/|?*\x00-\x1f\x7f]/g, '_').trim().replace(/[. ]+$/, '');
  const filename = safeName || `attachment-${props.mediaId}`;
  active = job;
  busy.value = true;
  try {
    const pick = browserSaveFilePicker();
    if (pick) {
      // 浏览器支持 showSaveFilePicker 时直接以 ReadableStream 边下边写，降低内存峰值
      await savePrivateStream(pick, filename, () => app.runWithContext(() => apiFetch<unknown, 'stream'>(path, {
        responseType: 'stream',
        headers: { Accept: 'application/octet-stream, application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: job.signal,
        async onResponse({ response }) {
          // 仅接受 200 且 Content-Type 为二进制流的响应，防止误把 JSON 错误或 HTML 当附件保存
          const binary = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === 'application/octet-stream';
          if (response.status !== 200 || !binary || !response.body) {
            await response.body?.cancel();
            // Preserve the normal authentication retry on HTTP errors.
            if (response.ok) throw new Error('Unexpected attachment response');
          }
        },
      })), job.signal);
      return;
    }
    // 降级路径：以 Blob 拉取完整文件并通过 Object URL 触发浏览器下载
    const file = await app.runWithContext(() => apiFetch<Blob, 'blob'>(path, {
      responseType: 'blob',
      headers: { Accept: 'application/octet-stream, application/json' },
      cache: 'no-store',
      redirect: 'error',
      signal: job.signal
    }));
    if (active !== job || auth.revision !== revision || job.signal.aborted) return;
    if (!(file instanceof Blob) || file.type !== 'application/octet-stream') {
      throw new Error('Unexpected attachment response');
    }
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    try { link.click(); }
    finally {
      link.remove();
      // 延迟释放 Object URL，确保浏览器已接管下载任务后再回收内存
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  } catch (error) {
    // 主动取消下载属于预期控制流，不弹出失败提示
    if (error instanceof DOMException && error.name === 'AbortError') return;
    if (active === job && auth.revision === revision && !job.signal.aborted) {
      toast.error(t('media.privateDownloadFailed'));
    }
  } finally {
    if (active === job) cancelDownload();
  }
}

// 登录身份变更、媒体 ID 切换或组件卸载时立即取消在途下载
onMounted(() => { unsubscribe = auth.subscribe(cancelDownload); });
watch(() => props.mediaId, cancelDownload, { flush: 'sync' });
onBeforeUnmount(() => {
  unsubscribe?.();
  cancelDownload();
});
</script>

<template>
  <button
    type="button"
    class="inline-flex min-w-0 items-center gap-2 rounded-md border border-border/60 bg-background px-3 py-2 text-sm hover:bg-accent disabled:opacity-60"
    @click.stop="busy ? cancelDownload() : download()"
  >
    <Loader2 v-if="busy" class="size-4 shrink-0 animate-spin" aria-hidden="true" />
    <Download v-else class="size-4 shrink-0" aria-hidden="true" />
    <span class="truncate">{{ busy ? t('media.cancelPrivateDownload') : fileName || t('media.privateDownload') }}</span>
    <span v-if="fileName && !busy" class="sr-only">{{ t('media.privateDownload') }}</span>
  </button>
</template>
