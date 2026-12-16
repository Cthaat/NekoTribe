// 用户头像上传安全校验工具：
// 通过读取文件头魔数（file-type）验证真实图片类型，并叠加扩展名白名单与 10MB 体积上限，
// 防止客户端伪造 Content-Type 或上传伪装扩展名的恶意/超大文件。
import path from 'path';
import type { File } from 'formidable';
import { fileTypeFromFile } from 'file-type';

// 允许的头像真实 MIME 类型、扩展名及单文件体积上限
const ALLOWED_MIME = [
  'image/jpeg',
  'image/png',
  'image/gif'
];
const ALLOWED_EXTS = ['.jpg', '.jpeg', '.png', '.gif'];
const MAX_SIZE = 10 * 1024 * 1024; // 10MB

/**
 * 校验 formidable 上传的头像临时文件是否合法（真实类型、扩展名与体积三重检查）。
 * 返回 `{ valid: true }` 或 `{ valid: false, message }` 供上传接口直接提示用户。
 */
export async function checkAvatarFile(file: File): Promise<{
  valid: boolean;
  message?: string;
}> {
  // 读取文件真实类型
  const typeInfo = await fileTypeFromFile(file.filepath);
  const realMime = typeInfo?.mime || '';
  const ext = path
    .extname(file.originalFilename || '')
    .toLowerCase();

  // 检查真实类型
  if (!ALLOWED_MIME.includes(realMime)) {
    return {
      valid: false,
      message: '仅支持jpg、png、gif格式的图片'
    };
  }
  // 检查扩展名
  if (!ALLOWED_EXTS.includes(ext)) {
    return { valid: false, message: '文件扩展名不被支持' };
  }
  // 检查大小
  if ((file.size || 0) > MAX_SIZE) {
    return { valid: false, message: '文件不能超过10MB' };
  }
  return { valid: true };
}
