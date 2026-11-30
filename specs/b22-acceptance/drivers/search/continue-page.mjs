import { isDeepStrictEqual as same } from 'node:util';

export const UTC_FF6 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STACKS = new Set(['nuxt','go','rust']);
const keys = {
  search:['before_at','before_kind','before_id'],
  thread:['before_at','before_id'],
  call:['before_at','before_call_id']
};

export class CursorMismatch extends Error {}

function verify(ref, context, stack) {
  return ref?.run === context.run && ref.trial === context.trial &&
    ref.stack === stack && ref.head === context.heads[stack] && ref.actor === context.actor &&
    ref.deploymentReceipt === context.deploymentReceipts[stack] && ID.test(ref.request);
}

/** read(cursor) performs one normal GET and returns {run,trial,stack,head,actor,deploymentReceipt,request,status,json}. */
export async function continuePage(kind, context, original, read) {
  const [producer,consumer,...extra] = context.target.split('->');
  if (!keys[kind] || extra.length || !STACKS.has(producer) || !STACKS.has(consumer) ||
      !verify(original,context,producer)) throw new TypeError('producer receipt does not match trial');
  const meta = original.json?.meta;
  const cursor = meta?.next_before;
  if (original.status !== 200 || original.json?.code !== 200 || meta?.has_next !== true ||
      !cursor || !same(Object.keys(cursor).sort(), [...keys[kind]].sort()) ||
      typeof cursor.before_at !== 'string' || !UTC_FF6.test(cursor.before_at) ||
      (kind !== 'call' && !(Number.isSafeInteger(cursor.before_id) && cursor.before_id > 0)) ||
      (kind === 'search' && !['channel','direct'].includes(cursor.before_kind)) ||
      (kind === 'call' && !(typeof cursor.before_call_id === 'string' &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(cursor.before_call_id)))) {
    throw new CursorMismatch('producer did not return a complete fresh cursor');
  }
  const next = await read(Object.freeze({...cursor}));
  if (!verify(next,context,consumer) || original.request === next.request) {
    throw new TypeError('consumer receipt does not match trial');
  }
  return next;
}
