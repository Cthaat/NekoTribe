// 本地文件存储向 S3 对象存储迁移的 CLI 入口。
// 通过 `esbuild` 在内存中即时编译 `scripts/lib/storage-s3-migration.ts` 并经由 Base64 Data URL 导入执行，
// 支持 `--plan`（只读核对清单与迁移计划）和 `--apply`（实际执行对象上传/迁移），无需预先构建 TS 产物。
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

// 参数约定：`--plan|--apply <local-storage-root> <manifest.json>`，多出或缺少参数均返回退出码 2。
const [mode,root,manifest,...extra] = process.argv.slice(2);
if (!['--plan','--apply'].includes(mode) || !root || !manifest || extra.length) {
  console.error('Usage: node scripts/migrate-storage-s3.mjs --plan|--apply <local-storage-root> <manifest.json>');
  process.exitCode = 2;
} else {
  try {
    // 内存内打包 TypeScript 实现模块为单文件 ESM，避免依赖外部 TS 运行时或污染磁盘临时文件。
    const entry = fileURLToPath(new URL('./lib/storage-s3-migration.ts',import.meta.url));
    const compiled = await build({entryPoints:[entry],platform:'node',format:'esm',bundle:true,write:false});
    const code = Buffer.from(compiled.outputFiles[0].text).toString('base64');
    const {migrateStorage} = await import(`data:text/javascript;base64,${code}`);
    try { console.info(JSON.stringify(await migrateStorage({root,manifest,apply:mode==='--apply'}))); }
    catch(error) {
      // 带 `cause` 的错误表示迁移库主动构造的安全业务错误，直接输出；其余异常回退为脱敏提示。
      if (error instanceof Error && error.cause) console.error(error.message);
      else console.error('Could not read the migration manifest or storage root.');
      process.exitCode = 1;
    }
  } catch {
    // 捕获 esbuild 编译或动态导入阶段的加载故障。
    console.error('Could not load the storage migration tool.');
    process.exitCode = 1;
  }
}
