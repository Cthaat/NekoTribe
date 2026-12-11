import { permitsTranslationLinks } from './translation-links';

const explicitUrl = /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:mailto|tel|data|javascript):|(?<!\w)\/\/[a-z0-9])/iu;
const emailAddress = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/u;
const handle = /[@＠][\p{L}\p{N}_][\p{L}\p{N}_.-]*/u;
const identifier = /(?:\b(?:user(?:_?id)?|author_id|account_id|session_id|uid)\b|用户(?:编号|ID)|账号(?:编号|ID))\s*[:=#：]?\s*\p{Nd}+/iu;
const phone = /(?<!\p{Nd})(?:\+|\()?[\p{Nd}](?:[ .()‐‑–-]*\p{Nd}){6,14}(?!\p{Nd})/u;
const date = /(?<!\p{Nd})(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\p{Nd})/gu;
const citation = /(?:\[[^\]\r\n]+\]\s*[(\[]|\[?\^\d+\]?|[\[【〔]\s*(?:(?:source|message|ref|引用|来源|消息)\s*[:#：]?\s*)?#?\p{Nd}+(?:\s*[,\-–]\s*\p{Nd}+)*\s*[\]】〕])/iu;

export function isChannelDigestText(value: string): boolean {
  if (!value.isWellFormed() || !/[^\p{White_Space}]/u.test(value) || Buffer.byteLength(value, 'utf8') > 16384) return false;
  const normalized = value.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  return /[^\p{White_Space}]/u.test(normalized) && permitsTranslationLinks('', normalized) &&
    !explicitUrl.test(normalized) && !emailAddress.test(normalized) &&
    !handle.test(normalized) && !identifier.test(normalized) &&
    !phone.test(normalized.replace(date, ' ')) && !citation.test(normalized) &&
    !/"(?:sources|citations|references)"\s*:/iu.test(normalized);
}
