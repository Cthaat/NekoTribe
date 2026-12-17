// 离线工作区恢复工具：从包含 `manifest.json`、Git `.bundle` 与管理文件的套件中重建四栈源码工作区。
// 恢复流程：校验目标目录不存在 -> 校验清单版本/四分支固定提交/bundle SHA-256 与 ref 头 ->
// 原子创建目标目录并克隆 `nuxt` 主仓，再挂载 `rust`/`flutter`/`go` 三个 worktree、复制管理文档并运行跨端契约自检。
// 安全不变量：绝不覆盖已有目录；中途失败保留现场目录便于排查，不自动删除。
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 四栈子目录到固定发布分支的映射，以及随工作区一起还原的顶层管理文件列表。
const layout = { nuxt: 'master', rust: 'Rust', flutter: 'Flutter', go: 'codex/go' };
const managementFiles = ['README.md', 'NekoTribe.code-workspace', 'docs/plans/2026-09-08-workspace-reorganization.md'];

/** 读取路径的 `lstat` 元数据；仅在目标不存在（`ENOENT`）时返回 `null`，其他文件系统错误继续抛出。 */
async function statIfPresent(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** 在指定目录同步调用 `git` CLI 并返回去除首尾空白的标准输出。 */
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * 执行完整离线工作区校验与恢复。
 * 校验全部通过后才会创建 `destination` 目录，恢复完成后额外调用 `scripts/contracts.mjs check` 确认四栈契约一致。
 */
export async function restoreWorkspace(kitRoot, destination) {
  const kit = resolve(kitRoot); const target = resolve(destination);
  if (await statIfPresent(target)) throw new Error('Target already exists; choose a new directory. Nothing was overwritten.');
  const manifest = JSON.parse(await readFile(join(kit, 'manifest.json'), 'utf8'));
  // 校验清单版本、纯文件名（禁止路径穿越）、`.bundle` 后缀与 64 位 SHA-256 格式。
  if (manifest.schemaVersion !== 1 || typeof manifest.file !== 'string' || basename(manifest.file) !== manifest.file
      || !/^[\w.-]+\.bundle$/.test(manifest.file) || !/^[a-f0-9]{64}$/.test(manifest.sha256 ?? '')) {
    throw new Error('Invalid workspace bundle manifest.');
  }
  const expectedBranches = Object.values(layout).sort();
  if (JSON.stringify(Object.keys(manifest.refs ?? {}).sort()) !== JSON.stringify(expectedBranches)
      || !Object.values(manifest.refs).every(commit => typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit))) {
    throw new Error('Manifest must pin the four approved branches.');
  }
  // 校验 bundle 与全部管理文件均为普通文件（排除符号链接），并流式核对 bundle 的 SHA-256 摘要。
  const bundle = join(kit, manifest.file);
  if (!(await lstat(bundle)).isFile()) throw new Error('Bundle must be an ordinary file.');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(bundle)) hash.update(chunk);
  if (hash.digest('hex') !== manifest.sha256) throw new Error('Bundle SHA-256 mismatch; target was not created.');
  for (const file of managementFiles) {
    if (!(await lstat(join(kit, 'management', file))).isFile()) throw new Error('Management files must be ordinary files.');
  }
  // 预检 git 可用性并核对 bundle 内的分支头与清单锁定的提交哈希完全一致。
  git(['--version'], kit);
  const heads = Object.fromEntries(git(['bundle', 'list-heads', bundle], kit).split(/\r?\n/).map(line => {
    const [commit, ref] = line.split(' '); return [ref, commit];
  }));
  for (const branch of expectedBranches) {
    if (heads[`refs/heads/${branch}`] !== manifest.refs[branch]) throw new Error('Bundle branch does not match the pinned source.');
  }
  // mkdir is deliberately non-recursive and atomic: an existing/racing target
  // is never adopted. A failed partial restore is retained, never auto-deleted.
  await mkdir(target);
  const nuxt = join(target, 'nuxt');
  try {
    // 以 `nuxt/` 为主克隆，其余三栈挂载为关联 worktree 并逐一复核检出提交；随后验证 bundle 完整性与跨端契约。
    git(['clone', '--branch', 'master', '--', bundle, nuxt], kit);
    for (const [directory, branch] of Object.entries(layout)) {
      if (directory !== 'nuxt') git(['-C', nuxt, 'worktree', 'add', '--track', '-b', branch, join(target, directory), `origin/${branch}`], kit);
      if (git(['-C', join(target, directory), 'rev-parse', 'HEAD'], kit) !== manifest.refs[branch]) throw new Error('Restored branch revision mismatch.');
    }
    git(['bundle', 'verify', bundle], nuxt);
    for (const file of managementFiles) {
      const output = join(target, file);
      await mkdir(dirname(output), { recursive: true });
      await copyFile(join(kit, 'management', file), output, constants.COPYFILE_EXCL);
    }
    execFileSync(process.execPath, ['scripts/contracts.mjs', 'check', '--workspace-root', target], {
      cwd: nuxt, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    return { target, refs: manifest.refs };
  } catch (error) {
    throw new Error(`Restore failed; partial directory preserved at ${target}.`, { cause: error });
  }
}

// 仅作为独立 CLI 运行时，默认恢复到脚本所在套件目录下的 `NekoTribe` 新目录。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length > 3) throw new Error('Usage: node restore-workspace.mjs [NEW_TARGET_DIRECTORY]');
    const kit = dirname(fileURLToPath(import.meta.url));
    const result = await restoreWorkspace(kit, process.argv[2] ?? join(kit, 'NekoTribe'));
    console.log(`Restored four workspaces at ${result.target}. No services were started.`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
