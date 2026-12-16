/**
 * B13 媒体分片上传组合式函数（app/composables/useB13MediaUpload.ts）
 * 职责：读取运行时开关 `b13MediaMultipartEnabled` 判断是否启用分片直传能力，
 * 封装 `v2UploadMediaB13` 并在上传过程中同步维护响应式进度状态 `activeProgress`，
 * 同时将实时进度回调透传给调用方组件。
 */
import { computed, ref } from 'vue';
import { v2UploadMediaB13, type V2B13UploadFileParams } from '@/api/v2/b13-media-multipart';
import type { V2MediaAsset } from '@/types/v2';
import type { B13UploadProgress } from '@/utils/b13-media-multipart';

/** 提供 B13 分片上传开关状态、响应式上传进度及上传/重置操作 */
export function useB13MediaUpload() {
  const runtimeConfig = useRuntimeConfig();
  // 仅当公开运行时配置显式为 true 时启用分片上传路径
  const isEnabled = computed(() => runtimeConfig.public?.b13MediaMultipartEnabled === true);
  const activeProgress = ref<B13UploadProgress | null>(null);

  /** 执行单文件 B13 分片上传，同步更新内部进度 Ref 并透传外部 onProgress 监听 */
  async function uploadMediaFile(
    params: Omit<V2B13UploadFileParams, 'onProgress'> & {
      onProgress?: (progress: B13UploadProgress) => void;
    }
  ): Promise<V2MediaAsset> {
    return await v2UploadMediaB13({
      ...params,
      onProgress: progress => {
        activeProgress.value = progress;
        params.onProgress?.(progress);
      }
    });
  }

  /** 清空当前展示的上传进度状态 */
  function resetProgress(): void {
    activeProgress.value = null;
  }

  return {
    isEnabled,
    activeProgress,
    uploadMediaFile,
    resetProgress
  };
}
