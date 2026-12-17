// AI 技能配置表（N_AI_SKILL_CONFIG）结构契约目录与就绪度变异场景同步脚本（--write 生成 / --check 校验）。
// 从数据库迁移定义提取 ai-skills 步骤与源码 SHA-256 生成 ai-skill-schema-catalog.json，
// 并基于 schemaFixture 构造 8 组就绪度变异用例写入或比对 ai-skill-readiness.json。
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {schemaFeatures} from '../server/database/schema-definition.mjs';
import {describeStep,planSchema} from '../server/database/schema.mjs';
import {schemaFixture} from '../tests/helpers/schema-fixture.mjs';

// 守卫 ai-skills 迁移步骤数量为 1，并计算 schema 定义源文件的 LF 规范化哈希与迁移账本描述
const feature=schemaFeatures.find(value=>value.id==='ai-skills');
if(!feature || feature.steps.length!==1)throw new Error('Skill schema changed; review catalog.');
const ledger=describeStep({id:'ledger',kind:'table',name:'N_SCHEMA_MIGRATIONS',sql:'CREATE TABLE N_SCHEMA_MIGRATIONS (step_id VARCHAR2(128) PRIMARY KEY, checksum VARCHAR2(64) NOT NULL, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)'});
const sources=['server/database/schema-definition.mjs','server/database/schema.mjs'].map(path=>({path,sha256:createHash('sha256').update(readFileSync(new URL(`../${path}`,import.meta.url),'utf8').replaceAll('\r\n','\n')).digest('hex')}));
// 组装共享只读目录及基于认证基线 + schemaFixture 的 8 组就绪度场景（含缺账本允许、缺表/缺列/列长变更/缺约束/账本篡改拒绝）
const catalog={id:'AI-SKILL-SCHEMA-CATALOG',revision:1,scope:'Read-only shared AI skill configuration schema; absence of ledger is allowed',sources,ledger,migrationChecksums:Object.fromEntries(planSchema().flatMap(group=>group.steps.map(step=>[step.id,step.checksum]))),feature:{id:'ai-skills',steps:feature.steps.map(describeStep)}};
const auth=JSON.parse(readFileSync(new URL('../specifications/scenarios/two-factor-readiness.json',import.meta.url),'utf8')).baseline;
const baseline={owner:auth.owner,ledgerPresent:true,tables:{N_SCHEMA_MIGRATIONS:auth.tables.N_SCHEMA_MIGRATIONS,N_AI_SKILL_CONFIG:schemaFixture().state.tables.get('N_AI_SKILL_CONFIG')},records:auth.records,sequences:{},indexes:{}};
const change=(op,path,value)=>({op,path,...(op==='set'?{value}:{})});
const vectors={id:'AI-SKILL-READINESS',revision:1,baseline,cases:[
 {id:'SKILL-SCHEMA-01',ready:true,mutations:[]},
 {id:'SKILL-SCHEMA-02',ready:true,mutations:[change('set',['ledgerPresent'],false)]},
 {id:'SKILL-SCHEMA-03',ready:false,mutations:[change('set',['owner','schema'],'OTHER')]},
 {id:'SKILL-SCHEMA-04',ready:false,mutations:[change('delete',['tables','N_AI_SKILL_CONFIG'])]},
 {id:'SKILL-SCHEMA-05',ready:false,mutations:[change('delete',['tables','N_AI_SKILL_CONFIG','columns',0])]},
 {id:'SKILL-SCHEMA-06',ready:false,mutations:[change('set',['tables','N_AI_SKILL_CONFIG','columns',2,'CHAR_LENGTH'],128)]},
 {id:'SKILL-SCHEMA-07',ready:false,mutations:[change('delete',['tables','N_AI_SKILL_CONFIG','constraints',1])]},
 {id:'SKILL-SCHEMA-08',ready:false,mutations:[change('set',['records',0,'CHECKSUM'],'bad')]}
]};
// 根据 --write 或 --check 落盘或校验两份规格文件，统一按 LF 换行对比
for(const [path,value] of [['../specifications/requirements/ai-skill-schema-catalog.json',catalog],['../specifications/scenarios/ai-skill-readiness.json',vectors]]) {
 const output=new URL(path,import.meta.url),text=JSON.stringify(value,null,2)+'\n';
 if(process.argv[2]==='--write')writeFileSync(output,text);
 else if(process.argv[2]==='--check'){if(readFileSync(output,'utf8').replaceAll('\r\n','\n')!==text)throw new Error('Skill schema data is stale.')}
 else throw new Error('Use --write or --check');
}
if(process.argv[2]==='--check')console.log('AI skill schema catalog and scenarios match migration definitions.');
