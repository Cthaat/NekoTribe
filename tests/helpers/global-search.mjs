import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

export async function searchModule(entry, overrides = {}) {
  const mocks = {
    '../../../utils/v2': `
      export const v2Execute=(c,sql,binds,auto=true)=>c.write(sql,binds,auto);
      export const v2Rows=(c,sql,binds)=>c.rows(sql,binds);
      export const v2One=async (c,sql,binds)=>(await c.rows(sql,binds))[0];
      export const v2Throw=(statusCode,message)=>{throw Object.assign(Error(message),{statusCode})};
    `,
    '../../../utils/redis': 'export const getRedisClient=()=>globalThis.searchFixtureRedis',
    '../../../utils/logging': 'export const logWarn=()=>{}',
    oracledb: 'export default {OUT_FORMAT_OBJECT:4002,STRING:2001,DB_TYPE_CLOB:2017}',
    ...overrides
  };
  const root = fileURLToPath(new URL('../../',import.meta.url));
  const {outputFiles} = await build({stdin:{contents:entry,resolveDir:root},bundle:true,write:false,format:'esm',
    platform:'node',plugins:[{name:'search-fixtures',setup(builder) {
      builder.onResolve({filter:/.*/},args=>Object.hasOwn(mocks,args.path)
        ? {path:args.path,namespace:'fixture'}
        : args.path.startsWith('~/') ? builder.resolve('./'+args.path.slice(2),{resolveDir:root,kind:args.kind}) : undefined);
      builder.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:mocks[args.path]}));
    }}]});
  return import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
}
