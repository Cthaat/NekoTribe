// AI 图片视觉理解与媒体替代文本（alt_text）客户端：调用视觉模型生成图片描述与标签建议，并支持持久化更新 alt 文本。
import { v2RequestData } from './client';

const altTextBytes = (text: string) => new TextEncoder().encode(text).length;
// 校验图片替代文本：必须为良构 UTF-16、不含 ASCII 控制字符且 UTF-8 编码不超过 500 字节
export const validImageAltText = (text: string) =>
  text.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(text) && altTextBytes(text) <= 500;

// 请求 AI 为指定媒体生成本地化（zh/en）图片描述及最多 5 个无重复标签，并校验标签字符数与安全格式
export async function describeAiMedia(mediaId: number, locale: 'zh' | 'en', signal: AbortSignal) {
  const result = await v2RequestData<{media_id:number;alt_text:string;tags:string[]}, {media_id:number;locale:'zh'|'en'}>(
    '/api/v2/ai/media/describe', {method:'POST',body:{media_id:mediaId,locale},signal,redirect:'error'},
  );
  // 按 Unicode 码点校验单个标签不超过 40 字符，且禁止空白、井号与控制字符
  if (result?.media_id !== mediaId || typeof result.alt_text !== 'string' || !result.alt_text.trim() ||
      !validImageAltText(result.alt_text) || !Array.isArray(result.tags) || result.tags.length > 5 ||
      new Set(result.tags).size !== result.tags.length || result.tags.some(tag => typeof tag !== 'string' ||
        !tag || !tag.isWellFormed() || [...tag].length > 40 || /[#\s\u0000-\u001f\u007f]/u.test(tag))) {
    throw new Error('Invalid image suggestion');
  }
  return result;
}

// 更新指定媒体文件的替代文本（首尾去空白后若为空串则后端清空为 null），并核对回执一致性
export async function updateImageAltText(mediaId: number, text: string, signal: AbortSignal) {
  const altText = text.trim();
  const result = await v2RequestData<{media_id:number;alt_text:string|null},{alt_text:string}>(
    `/api/v2/media/${mediaId}`, {method:'PATCH',body:{alt_text:altText},signal,redirect:'error'},
  );
  if (result?.media_id !== mediaId || result.alt_text !== (altText || null)) throw new Error('Invalid alt text receipt');
}
