// AI 公开服务条款目录跨仓同步与一致性校验脚本（--write 生成 / --check 校验）。
// 先核验前端条款页 app/pages/auth/terms.vue 满足契约结构，再汇总中英文 i18n 文案构建条款目录 JSON，
// 同步写入或比对 Nuxt、Rust、Go 三仓的共享契约文件，确保各后端使用完全一致的条款摘要来源。
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildPublicTermsCatalog,checkPublicTermsPage} from './lib/ai-public-terms-catalog.mjs';

// 仅接受单一模式参数（--write 或 --check），读取条款页并执行结构守卫检查
const mode=process.argv[2];
if(!['--write','--check'].includes(mode) || process.argv.length!==3) throw new Error('Use --write or --check');
const read=locale=>JSON.parse(readFileSync(new URL(`../i18n/locales/${locale}.json`,import.meta.url),'utf8'));
const page=readFileSync(new URL('../app/pages/auth/terms.vue',import.meta.url),'utf8');
checkPublicTermsPage(page);
// 构建确定性条款目录文本，并同步落盘或按 LF 规范化比对三端仓库的共享副本
const text=JSON.stringify(buildPublicTermsCatalog({zh:read('zh'),en:read('en')}),null,2)+'\n';
for(const path of ['../specifications/requirements/ai-public-terms-catalog.json','../../rust/contracts/requirements/ai-public-terms-catalog.json','../../go/contracts/requirements/ai-public-terms-catalog.json']) {
  const url=new URL(path,import.meta.url);
  if(mode==='--write') {mkdirSync(dirname(fileURLToPath(url)),{recursive:true});writeFileSync(url,text,'utf8');}
  else if(readFileSync(url,'utf8').replaceAll('\r\n','\n')!==text) throw new Error(`Public terms catalog is stale: ${path}`);
}
if(mode==='--check') console.log('Public terms catalog matches page translations and shared copies.');
