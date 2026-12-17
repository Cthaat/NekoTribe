/**
 * AI 公开条款与技能配置维护运行时的 esbuild 打包模块。
 * 将服务端 TypeScript 权威组件编译为独立的 CJS 维护产物（可写盘或内存返回），
 * 并以只读 schema 就绪实现与禁用鉴权桩替换 Nuxt 运行时别名，隔离离线维护边界。
 */
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');

/** Bundle the same reviewed component for a source checkout or production image. */
// 打包公开条款发布/解析与技能配置发布模块；外部依赖保持 external，通过 maintenance-boundary 插件隔离 Nuxt 服务端依赖
export async function buildTermsMaintenanceBundle({outfile}={}) {
  const {build}=await import('esbuild');
  // 维护态 schema 就绪检查桩：强制拦截任何非 SELECT 语句
  const readiness=`import oracledb from 'oracledb';import {assertSchemaReady} from './server/database/schema.mjs';export async function requireFeatureSchema(connection,feature){await assertSchemaReady({async execute(sql,binds={}){if(!/^SELECT\\b/i.test(sql.trim()))throw Error('readonly');return connection.execute(sql,binds,{outFormat:oracledb.OUT_FORMAT_OBJECT})}},feature)}`;
  const stubs={'~/server/database/readiness':readiness,'~/server/utils/v2':`export function v2Auth(){throw Error('not available in maintenance')}`};
  return build({stdin:{contents:`export {changeTermsAuthority} from './server/services/ai/public-terms-publication.ts';export {termsCatalogDigest} from './server/services/ai/public-terms-authority.ts';export {parseTermsCatalog} from './server/services/ai/public-terms-source.ts';export {publishSkillConfig} from './server/services/ai/skill-config-publication.ts';export {SkillRegistry} from './server/services/ai/skill-selection.ts'`,resolveDir:root,loader:'ts'},bundle:true,write:!!outfile,...(outfile?{outfile}:{}),platform:'node',format:'cjs',packages:'external',plugins:[{name:'maintenance-boundary',setup(b){b.onResolve({filter:/.*/},a=>Object.hasOwn(stubs,a.path)?{path:a.path,namespace:'maintenance'}:undefined);b.onLoad({filter:/.*/,namespace:'maintenance'},a=>({contents:stubs[a.path],resolveDir:root,loader:'js'}))}}]});
}
