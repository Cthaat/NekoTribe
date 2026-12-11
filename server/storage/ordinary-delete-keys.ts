import { ownedPreviewKeys } from './variant-keys';
import {normalizeLocalStorageKey} from './local-path';

const ordinaryKey = /^(posts|private\/(?:chat|post))\/(?:images|videos|audio|files)\/([1-9][0-9]*)\/[0-9]{4}\/(?:0[1-9]|1[0-2])\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[a-z0-9]{1,16}$/;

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
export function ordinaryDeleteKeys(owner: number, scope: string, original: string, thumb: string | null, medium: string | null) {
  const match = ordinaryKey.exec(original);
  if (!Number.isSafeInteger(owner) || owner < 1 || (match && match[2] !== String(owner))) return null;
  if (normalizeLocalStorageKey(original) !== original) return null;
  const expectedPrefix = scope === 'public' ? 'posts' : 'private/' + scope;
  if (!['public','post','chat'].includes(scope) || !original.startsWith(expectedPrefix+'/')) return null;
  if (thumb === null && medium === null) return [original];
  const owned = ownedPreviewKeys(original);
  if (!owned || thumb !== owned.thumb || medium !== owned.medium) return null;
  return [original, thumb, medium];
}
