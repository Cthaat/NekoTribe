/**
 * AI 公开服务条款目录提取与前端页面结构一致性校验工具。
 * 仅从多语言配置（i18n/locales）抽取公开条款页已展示的四个固定章节，并校验 terms.vue 页面渲染键未偏离，
 * 供规格生成与 parity.mjs 漂移检测共同使用。
 */
const sections=['acceptance','accounts','conduct','termination'];
// 校验单段条款文案为合法 UTF-16、非纯空白且不超过 64KB
const text=(value,path)=>{
  if(typeof value!=='string' || !value.isWellFormed() || !value.trim() || Buffer.byteLength(value,'utf8')>65536) throw new Error(`Invalid public terms text: ${path}`);
  return value;
};

/** Extract only text already displayed on the public terms page; this is not a retrieval index. */
// 按中/英文顺序组装标准化公开条款目录（conduct 章节额外附加警示标题与 3 条禁止事项）
export function buildPublicTermsCatalog(locales) {
  const documents=[];
  for(const locale of ['zh','en']) {
    const terms=locales?.[locale]?.auth?.terms?.sections;
    if(!terms || typeof terms!=='object') throw new Error(`Missing terms: ${locale}`);
    for(const section of sections) {
      const value=terms[section];
      const title=text(value?.title,`${locale}.${section}.title`);
      const blocks=[text(value?.content,`${locale}.${section}.content`)];
      if(section==='conduct') {
        blocks.push(text(value?.alertTitle,`${locale}.${section}.alertTitle`));
        for(const item of ['item1','item2','item3']) blocks.push(text(value?.prohibited?.[item],`${locale}.${section}.${item}`));
      }
      documents.push({key:`terms.${section}`,locale,href:`/${locale}/auth/terms#${section}`,title,blocks});
    }
  }
  return {id:'AI-PUBLIC-TERMS-CATALOG',revision:1,source:'i18n/locales/{locale}.json#auth.terms.sections',documents};
}

/** 校验 app/pages/auth/terms.vue 仍包含所有预期章节锚点与 i18n 渲染键，防止页面改版后目录与展示脱节。 */
export function checkPublicTermsPage(page) {
  for(const section of sections) {
    if(!page.includes(`id: '#${section}'`) || !page.includes(`auth.terms.sections.${section}.content`)) throw new Error(`Terms page structure changed: ${section}`);
  }
  for(const key of ['alertTitle','prohibited.item1','prohibited.item2','prohibited.item3']) {
    if(!page.includes(`auth.terms.sections.conduct.${key}`)) throw new Error(`Terms page structure changed: ${key}`);
  }
}
