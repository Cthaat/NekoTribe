// 媒体预览变体与原图存储键映射工具：统一处理 B13 v1 公开分片目录布局
// （.../b13/v1/<owner>/<media>/<uuid>/{original,thumb.jpg,medium.jpg}）
// 与普通上传后缀布局（<original>.{thumb,medium}.jpg），供 S3 读取与删除归属校验复用。
const sessionPath = /^posts\/b13\/v1\/[1-9][0-9]*\/[1-9][0-9]*\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/(original|thumb\.jpg|medium\.jpg)$/;

// 将任意预览变体键或原图键映射回其归属的原图存储键。
export function variantOwner(key: string) {
  if (sessionPath.test(key)) return key.slice(0,key.lastIndexOf('/')+1)+'original';
  return key.replace(/\.(thumb|medium)\.jpg$/, '');
}
// 根据公开 posts/ 原图键派生其专属的 thumb 与 medium 预览键；非公开前缀返回 null。
export function ownedPreviewKeys(original: string) {
  if (!original.startsWith('posts/')) return null;
  if (sessionPath.test(original) && original.endsWith('/original')) {
    const prefix = original.slice(0,-8);
    return {thumb:prefix+'thumb.jpg',medium:prefix+'medium.jpg'};
  }
  return {thumb:original+'.thumb.jpg',medium:original+'.medium.jpg'};
}
// 判断存储键是否符合 B13 v1 公开分片对象（原图或预览变体）路径格式。
export function multipartPublicKey(key: string) { return sessionPath.test(key); }
