// 普通媒体对象删除键归属校验模块：验证对象键格式、用户 ID 归属、作用域前缀及预览图配对关系，
// 供资产加锁阶段与后台删除重放阶段复用，防止非分片（非 b13）删除流程越权或误删他人对象。
import { ownedPreviewKeys } from './variant-keys';
import {normalizeLocalStorageKey} from './local-path';

// 标准普通上传对象键正则：捕获作用域前缀与拥有者用户 ID（支持 UUIDv4 文件名与 1..16 位小写后缀）。
const ordinaryKey = /^(posts|private\/(?:chat|post))\/(?:images|videos|audio|files)\/([1-9][0-9]*)\/[0-9]{4}\/(?:0[1-9]|1[0-2])\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[a-z0-9]{1,16}$/;

// 校验单个待删键是否为指定用户可按普通删除流程处理的合法目标：
// 拒绝超长键、归属用户不匹配、b13 分片协议键、私有作用域派生预览键及非法路径字符。
export function isOrdinaryTarget(owner:number, key:string, original:boolean) {
  if (!Number.isSafeInteger(owner) || owner<1 || !key || Buffer.byteLength(key)>500) return false;
  const match=ordinaryKey.exec(key.replace(/\.(?:thumb|medium)\.jpg$/,''));
  if (match && match[2]!==String(owner)) return false;
  if (!/^(?:posts|avatars|private\/(?:chat|post))\//.test(key) ||
      /^(?:posts|private\/(?:chat|post))\/b13\//.test(key) || (!original && key.startsWith('private/'))) return false;
  try { return normalizeLocalStorageKey(key)===key; } catch { return false; }
}

// Use the same proof both under the asset lock and before replay. In
// particular, a managed URL by itself says nothing about which row owns it.
// 校验并展开一行普通媒体记录对应的待删对象键集合（原图，或原图 + 成对 thumb/medium 预览图）：
// 任何归属、作用域前缀或预览键派生关系不匹配均返回 null 拒绝删除。
export function ordinaryDeleteKeys(owner: number, scope: string, original: string, thumb: string | null, medium: string | null) {
  const match = ordinaryKey.exec(original);
  if (!Number.isSafeInteger(owner) || owner < 1 || (match && match[2] !== String(owner))) return null;
  if (normalizeLocalStorageKey(original) !== original) return null;
  const expectedPrefix = scope === 'public' ? 'posts' : 'private/' + scope;
  if (!['public','post','chat'].includes(scope) || !original.startsWith(expectedPrefix+'/')) return null;
  if (thumb === null && medium === null) return [original];
  // 若存在预览键，要求 thumb 与 medium 成对出现且严格匹配从原图键派生的预期预览键。
  const owned = ownedPreviewKeys(original);
  if (!owned || thumb !== owned.thumb || medium !== owned.medium) return null;
  return [original, thumb, medium];
}
