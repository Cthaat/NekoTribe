// 频道摘要模型输出的安全与合规校验模块。
// 防止摘要文本中出现外链、联系方式、个人身份标识、@提及或伪造的引用标记，
// 被 `channel-digest.ts` 在推理完成后作为输出守卫调用。

import { permitsTranslationLinks } from './translation-links';

// 禁止出现的显式协议链接、协议相对链接与常见联系方式/身份标识模式。
const explicitUrl = /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:mailto|tel|data|javascript):|(?<!\w)\/\/[a-z0-9])/iu;
const emailAddress = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/u;
const handle = /[@＠][\p{L}\p{N}_][\p{L}\p{N}_.-]*/u;
const identifier = /(?:\b(?:user(?:_?id)?|author_id|account_id|session_id|uid)\b|用户(?:编号|ID)|账号(?:编号|ID))\s*[:=#：]?\s*\p{Nd}+/iu;
// 电话号码匹配与 ISO 日期模式（校验电话前先剥离合法日期以防误拦截）。
const phone = /(?<!\p{Nd})(?:\+|\()?[\p{Nd}](?:[ .()‐‑–-]*\p{Nd}){6,14}(?!\p{Nd})/u;
const date = /(?<!\p{Nd})(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\p{Nd})/gu;
// 禁止模型在正文中擅自生成 Markdown 链接、脚注或编号来源引用标记。
const citation = /(?:\[[^\]\r\n]+\]\s*[(\[]|\[?\^\d+\]?|[\[【〔]\s*(?:(?:source|message|ref|引用|来源|消息)\s*[:#：]?\s*)?#?\p{Nd}+(?:\s*[,\-–]\s*\p{Nd}+)*\s*[\]】〕])/iu;

/**
 * 校验模型生成的频道摘要是否为合法、非空、未超长且不含敏感信息或引用标记的纯文本。
 * 校验前执行 NFKC 归一化并移除默认可忽略字符，防止全角字符或零宽字符绕过正则检查。
 */
export function isChannelDigestText(value: string): boolean {
  if (!value.isWellFormed() || !/[^\p{White_Space}]/u.test(value) || Buffer.byteLength(value, 'utf8') > 16384) return false;
  const normalized = value.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  // 传入空原文给 `permitsTranslationLinks`，确保输出中不出现任何新引入的 URL/域名链接。
  return /[^\p{White_Space}]/u.test(normalized) && permitsTranslationLinks('', normalized) &&
    !explicitUrl.test(normalized) && !emailAddress.test(normalized) &&
    !handle.test(normalized) && !identifier.test(normalized) &&
    !phone.test(normalized.replace(date, ' ')) && !citation.test(normalized) &&
    !/"(?:sources|citations|references)"\s*:/iu.test(normalized);
}
