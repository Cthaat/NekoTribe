const sessionPath = /^posts\/b13\/v1\/[1-9][0-9]*\/[1-9][0-9]*\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/(original|thumb\.jpg|medium\.jpg)$/;

export function variantOwner(key: string) {
  if (sessionPath.test(key)) return key.slice(0,key.lastIndexOf('/')+1)+'original';
  return key.replace(/\.(thumb|medium)\.jpg$/, '');
}
export function ownedPreviewKeys(original: string) {
  if (!original.startsWith('posts/')) return null;
  if (sessionPath.test(original) && original.endsWith('/original')) {
    const prefix = original.slice(0,-8);
    return {thumb:prefix+'thumb.jpg',medium:prefix+'medium.jpg'};
  }
  return {thumb:original+'.thumb.jpg',medium:original+'.medium.jpg'};
}
export function multipartPublicKey(key: string) { return sessionPath.test(key); }
