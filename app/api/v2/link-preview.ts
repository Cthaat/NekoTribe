// 站外链接预览客户端：向后端请求目标 URL 的标题与摘要元数据，并在前端用 previewUrl 对返回地址做安全协议校验。
import { previewUrl } from '@/utils/link-preview';
import { v2RequestData } from './client';

// 链接预览卡片渲染所需的标准化字段
export interface V2LinkPreview {
  url: string;
  title: string;
  description: string;
  site_name: string;
}

// 拉取外部链接预览信息：若服务端无可用摘要、字段类型异常或规范化 URL 未通过安全校验，则安静降级返回 null
export async function v2GetLinkPreview(url: string, signal: AbortSignal): Promise<V2LinkPreview | null> {
  const data = await v2RequestData<{ preview: V2LinkPreview | null }, undefined, { url: string }>(
    '/api/v2/links/preview', { query: { url }, signal },
  );
  const preview = data?.preview;
  if (!preview || typeof preview.url !== 'string' || typeof preview.title !== 'string' || typeof preview.description !== 'string' ||
      typeof preview.site_name !== 'string') return null;
  const canonical = previewUrl(preview.url);
  return canonical ? { ...preview, url: canonical } : null;
}
