import { computed, ref } from 'vue';
import { v2UploadMediaB13, type V2B13UploadFileParams } from '@/api/v2/b13-media-multipart';
import type { V2MediaAsset } from '@/types/v2';
import type { B13UploadProgress } from '@/utils/b13-media-multipart';

export function useB13MediaUpload() {
  const runtimeConfig = useRuntimeConfig();
  const isEnabled = computed(() => runtimeConfig.public?.b13MediaMultipartEnabled === true);
  const activeProgress = ref<B13UploadProgress | null>(null);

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
