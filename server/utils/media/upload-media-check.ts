// 帖子媒体上传校验与元数据解析工具：
// 1. 通过文件头魔数（file-type）、扩展名白名单与 500MB 体积上限拦截非法上传；
// 2. 借助 sharp 与 ffprobe/ffmpeg 提取图片尺寸、音视频宽高/时长并可选生成缩略图；
// 3. 元数据解析或缩略图生成失败时采取降级容错策略，不阻断合法媒体文件本身上传。
import path from 'path';
import type { File } from 'formidable';
import { fileTypeFromFile } from 'file-type';
import sharp from 'sharp';
import ffprobe from 'ffprobe-static';
import { promisify } from 'util';
import { execFile } from 'child_process';

// 使用 execFile 而非 shell exec，避免文件路径中的特殊字符触发命令注入
const execFileAsync = promisify(execFile);

// 允许上传的真实 MIME 类型白名单（依据文件头魔数识别结果匹配）
const ALLOWED_MIME = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg'
];
// 允许的原始文件扩展名白名单（统一转小写后比对）
const ALLOWED_EXTS = [
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.mp4',
  '.webm',
  '.ogg',
  '.mp3',
  '.wav'
];
// 单文件最大体积限制（500MB）
const MAX_SIZE = 500 * 1024 * 1024; // 500MB

/**
 * 将真实 MIME 类型归一化为业务侧使用的媒体大类，其中 GIF 单独区分以保留动图处理逻辑。
 */
function getMediaType(
  mime: string
): 'image' | 'gif' | 'video' | 'audio' | 'unknown' {
  if (mime.startsWith('image/')) {
    if (mime === 'image/gif') return 'gif';
    return 'image';
  }
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'unknown';
}

// 获取图片尺寸
async function getImageDimensions(
  filePath: string
): Promise<{ width: number; height: number } | null> {
  try {
    const metadata = await sharp(filePath).metadata();
    return {
      width: metadata.width || 0,
      height: metadata.height || 0
    };
  } catch (error) {
    console.error('获取图片尺寸失败:', error);
    return null;
  }
}

// 获取视频/音频信息 - 修复 ffprobe 路径问题
async function getMediaInfo(filePath: string): Promise<{
  width?: number;
  height?: number;
  duration?: number;
} | null> {
  try {
    // 正确获取 ffprobe 路径
    const ffprobePath = ffprobe.path || ffprobe;

    const { stdout } = await execFileAsync(String(ffprobePath), [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath
    ], {
      timeout: 30000, // 30秒超时
      encoding: 'utf8'
    });

    const info = JSON.parse(stdout);

    // 分别定位首个视频流和音频流，供后续提取分辨率与回退时长
    const videoStream = info.streams?.find(
      (stream: any) => stream.codec_type === 'video'
    );
    const audioStream = info.streams?.find(
      (stream: any) => stream.codec_type === 'audio'
    );

    const result: {
      width?: number;
      height?: number;
      duration?: number;
    } = {};

    // 获取视频尺寸
    if (videoStream) {
      result.width = videoStream.width || 0;
      result.height = videoStream.height || 0;
    }

    // 获取时长
    // 优先读取容器级 format.duration，缺失时依次回退到视频流和音频流时长
    if (info.format?.duration) {
      result.duration = Math.round(
        parseFloat(info.format.duration)
      );
    } else if (videoStream?.duration) {
      result.duration = Math.round(
        parseFloat(videoStream.duration)
      );
    } else if (audioStream?.duration) {
      result.duration = Math.round(
        parseFloat(audioStream.duration)
      );
    }

    return result;
  } catch (error) {
    console.error('获取媒体信息失败:', error);
    return null;
  }
}

// 生成缩略图
// 图片/GIF 使用 sharp 等比缩放并转存 JPEG；视频调用 ffmpeg 抽取第 1 帧并限制最大边长 300px
async function generateThumbnail(
  filePath: string,
  outputPath: string,
  mediaType: string
): Promise<string | null> {
  try {
    if (mediaType === 'image' || mediaType === 'gif') {
      // 图片缩略图
      await sharp(filePath)
        .resize(300, 300, {
          fit: 'inside',
          withoutEnlargement: true
        })
        .jpeg({ quality: 80 })
        .toFile(outputPath);
      return outputPath;
    } else if (mediaType === 'video') {
      // 视频缩略图 - 提取第一帧
      await execFileAsync('ffmpeg', [
        '-i',
        filePath,
        '-vframes',
        '1',
        '-vf',
        'scale=300:300:force_original_aspect_ratio=decrease',
        '-y',
        outputPath
      ]);
      return outputPath;
    }
    return null;
  } catch (error) {
    console.error('生成缩略图失败:', error);
    return null;
  }
}

/**
 * 完整校验上传媒体文件并解析元数据。
 * - 先校验魔数 MIME、扩展名与体积上限；任一项不通过立即返回 `{ valid: false, message }`。
 * - 校验通过后按类型解析宽高/时长，若传入 `generateThumbnail`、`thumbnailDir`、`tweetId` 则额外生成缩略图并返回对外访问路径。
 */
export async function checkMediaFile(
  file: File,
  options?: {
    generateThumbnail?: boolean;
    thumbnailDir?: string;
    tweetId?: string;
  }
): Promise<{
  valid: boolean;
  message?: string;
  fileType?:
    | 'image'
    | 'gif'
    | 'video'
    | 'audio'
    | 'unknown';
  width?: number;
  height?: number;
  duration?: number;
  thumbnailPath?: string;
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
      message:
        '仅支持图片(jpg、png、gif)、视频(mp4、webm、ogg)、音频(mp3、wav、ogg)格式文件'
    };
  }
  // 检查扩展名
  if (!ALLOWED_EXTS.includes(ext)) {
    return { valid: false, message: '文件扩展名不被支持' };
  }
  // 检查大小
  if ((file.size || 0) > MAX_SIZE) {
    return { valid: false, message: '文件不能超过500MB' };
  }

  const fileType = getMediaType(realMime);

  // 获取媒体信息
  let width: number | undefined;
  let height: number | undefined;
  let duration: number | undefined;
  let thumbnailPath: string | undefined;

  try {
    if (fileType === 'image' || fileType === 'gif') {
      // 获取图片尺寸
      const dimensions = await getImageDimensions(
        file.filepath
      );
      if (dimensions) {
        width = dimensions.width;
        height = dimensions.height;
      }
    } else if (
      fileType === 'video' ||
      fileType === 'audio'
    ) {
      // 获取视频/音频信息
      const mediaInfo = await getMediaInfo(file.filepath);
      if (mediaInfo) {
        width = mediaInfo.width;
        height = mediaInfo.height;
        duration = mediaInfo.duration;
      }
    }

    // 生成缩略图
    if (
      options?.generateThumbnail &&
      options?.thumbnailDir &&
      options?.tweetId
    ) {
      const thumbnailFileName = `thumb_${options.tweetId}_${Date.now()}.jpg`;
      const thumbnailFullPath = path.join(
        options.thumbnailDir,
        thumbnailFileName
      );

      const generatedThumbnail = await generateThumbnail(
        file.filepath,
        thumbnailFullPath,
        fileType
      );
      if (generatedThumbnail) {
        thumbnailPath = `/storage/media/${options.tweetId}/thumbnails/${thumbnailFileName}`;
      }
    }
  } catch (error) {
    console.error('处理媒体文件信息时出错:', error);
    // 继续执行，不因为获取元数据失败而拒绝文件
  }

  return {
    valid: true,
    fileType,
    width,
    height,
    duration,
    thumbnailPath
  };
}

// 简化版本，只做基本检查
// 跳过 sharp/ffprobe 元数据提取与缩略图生成，仅验证真实魔数 MIME、扩展名与文件大小上限
export async function checkMediaFileBasic(
  file: File
): Promise<{
  valid: boolean;
  message?: string;
  fileType?:
    | 'image'
    | 'gif'
    | 'video'
    | 'audio'
    | 'unknown';
}> {
  const typeInfo = await fileTypeFromFile(file.filepath);
  const realMime = typeInfo?.mime || '';
  const ext = path
    .extname(file.originalFilename || '')
    .toLowerCase();

  if (!ALLOWED_MIME.includes(realMime)) {
    return {
      valid: false,
      message:
        '仅支持图片(jpg、png、gif)、视频(mp4、webm、ogg)、音频(mp3、wav、ogg)格式文件'
    };
  }

  if (!ALLOWED_EXTS.includes(ext)) {
    return { valid: false, message: '文件扩展名不被支持' };
  }

  if ((file.size || 0) > MAX_SIZE) {
    return { valid: false, message: '文件不能超过500MB' };
  }

  return {
    valid: true,
    fileType: getMediaType(realMime)
  };
}
