#!/usr/bin/env python3
# 纯离线跨端契约快照验证器（仅读取本地 Git 对象库，不访问网络且禁用懒拉取与对象替换）。
# 根据指定提交中的 `scripts/fixtures/b11-offline-snapshots.json`，校验四栈源码契约包、可选暂存提交与 OpenAPI 摘要，
# 再在临时目录物化四栈源码并调用冻结版本的 `scripts/contracts.mjs` 和 `scripts/parity.mjs` 执行离线门禁，输出 JSON 回执。
"""Verify a pinned NekoTribe contract snapshot using only local Git objects."""
import argparse
from dataclasses import dataclass
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import unicodedata

STACKS = ("nuxt", "go", "rust", "flutter")
RECORD = "scripts/fixtures/b11-offline-snapshots.json"
DOCS = ("v2.openapi.json", "runtime-addresses.md")
GATES = ("scripts/contracts.mjs", "scripts/parity.mjs")
# Local imports of the two gates at both frozen verifier commits (other imports are node: builtins).
GATE_MODULES = (*GATES, "scripts/lib/parity.mjs", "scripts/lib/ai-public-terms-catalog.mjs")
# 各栈契约目录中允许在物化时保留的非共享原生文件白名单（如 `.gitattributes` 与 Go 侧契约封装）。
RETAINED = {"nuxt": (), "go": ("contracts/.gitattributes", "contracts/public_terms.go",
                               "contracts/schema_catalog.go"),
            "rust": ("contracts/.gitattributes",), "flutter": ("contracts/.gitattributes",)}
# 强制关闭 Git 懒拉取、replace refs 与终端交互提示，确保校验完全基于本地不可变对象。
ENV = {**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1",
       "GIT_TERMINAL_PROMPT": "0"}


# 断言辅助函数：不满足条件时抛出统一的 ValueError 以便顶层入口收敛退出码。
def require(condition, message):
    if not condition:
        raise ValueError(message)


# 计算字节串的 SHA-256 十六进制摘要。
def digest(data):
    return hashlib.sha256(data).hexdigest()


# 在指定仓库目录以严格离线环境变量执行 git 子命令并返回原始字节输出。
def git(repo, *args, data=None):
    return subprocess.check_output(["git", "-C", str(repo), *args], input=data, env=ENV)


# 校验给定引用必须是 40 位小写十六进制 SHA 且在本地对象库中确为 commit 对象。
def commit(repo, ref):
    require(isinstance(ref, str) and re.fullmatch("[0-9a-f]{40}", ref), f"expected full commit: {ref}")
    require(git(repo, "cat-file", "-t", ref).strip() == b"commit", f"expected commit object: {ref}")
    return ref


# Git 树条目不可变值对象：记录文件权限模式（如 `100644`）及对应 blob 对象 ID。
@dataclass(frozen=True)
class Entry:
    mode: str
    blob: str


# 路径安全护栏：禁止空段、`.`、`..`、`.git` 段落以及反斜杠/冒号/控制字符，防止归档与落盘路径穿越。
def safe_path(path):
    parts = path.split("/")
    require(all(part not in ("", ".", "..") and part.casefold() != ".git" for part in parts)
            and not any(c in path for c in "\\:\x00\r\n\t"), f"unsafe path: {path!r}")


# 递归枚举 Git 树对象下的全部条目：校验路径安全、NFC+大小写折叠防跨平台重名冲突，并拒绝空目录树（空树 OID）。
def listing(repo, tree):
    files = {}
    spellings = {}
    for row in git(repo, "ls-tree", "-rz", "-t", tree).split(b"\0"):
        if not row:
            continue
        header, name = row.split(b"\t", 1)
        mode, kind, oid = header.decode("ascii").split()
        path = name.decode("utf-8")
        safe_path(path)
        key = unicodedata.normalize("NFC", path).casefold()
        require(key not in spellings, f"path collision: {path}")
        spellings[key] = path
        if kind == "tree":
            # `4b825dc6...` 为 Git 固定空树哈希，若树中包含空目录则判定结构异常。
            require(oid != "4b825dc642cb6eb9a060e54bf8d69288fbee4904", f"extra empty directory: {path}")
        else:
            files[path] = Entry(mode, oid)
    return files


# 通过单次 `git cat-file --batch` 批量读取去重后的全部 blob 内容，校验每个对象的类型、长度与尾随换行符。
def blobs(repo, entries):
    ids = sorted({entry.blob for entry in entries})
    stream = io.BytesIO(git(repo, "cat-file", "--batch", data=("\n".join(ids) + "\n").encode()))
    result = {}
    for oid in ids:
        actual, kind, size = stream.readline().decode("ascii").split()
        require(actual == oid and kind == "blob", f"expected regular blob: {oid}")
        result[oid] = stream.read(int(size))
        require(len(result[oid]) == int(size) and stream.read(1) == b"\n", f"incomplete blob: {oid}")
    return result


# 严格比对实际路径集合与期望路径集合，报告首个缺失或多余路径。
def exact_paths(actual, expected, label):
    for diff, name in ((expected - actual, "missing"), (actual - expected, "extra")):
        require(not diff, f"{label}: {name} path: {min(diff) if diff else ''}")


# 计算有序条目清单（路径、模式、Git blob OID、内容 SHA-256）的规范 JSON 摘要，用于校验快照防篡改。
def manifest(files, contents):
    rows = [[p, e.mode, e.blob, digest(contents[e.blob])] for p, e in sorted(files.items())]
    return digest(json.dumps(rows, separators=(",", ":"), ensure_ascii=False).encode() + b"\n")


# 从权威 `specifications/parity.json` 账本解析指定栈的共享契约路径到期望 SHA-256 的映射，并校验命名空间边界。
def mapping(ledger, stack):
    paths = {}
    sources = set()
    for row in ledger["sharedFiles"]:
        src = row["source"]["path"]
        safe_path(src)
        require(src not in sources and src.startswith(("specifications/requirements/", "specifications/scenarios/")),
                f"invalid or duplicate shared source: {src}")
        sources.add(src)
        if stack != "nuxt" and stack not in row["copies"]:
            continue
        path = src if stack == "nuxt" else row["copies"][stack]
        safe_path(path)
        require(stack == "nuxt" or path.startswith(("contracts/requirements/", "contracts/scenarios/")),
                f"unexpected copy namespace: {path}")
        require(path not in paths, f"{stack}: duplicate mapped path: {path}")
        paths[path] = row["source"]["sha256"]
    return paths


# 从锁定源码提交中提取指定栈的契约文件包并逐一核对共享账本摘要（统一 CRLF->LF 后比对 SHA-256）。
def source_pack(repo, stack, pin, ledger):
    source = commit(repo, pin["source"])
    location = "specifications" if stack == "nuxt" else "contracts"
    entries = {location + "/" + p: e for p, e in listing(repo, source + ":" + location).items()}
    shared = mapping(ledger, stack)
    require(len(shared) == pin["shared"], f"{stack}: shared mapping count")
    domain = (location + "/requirements/", location + "/scenarios/")
    if stack != "nuxt":
        # A pinned source checkout can carry a historical copy mapped only to peers.
        # This distinction applies to source selection, never to a stage or the projection.
        peer_only = {path for row in ledger["sharedFiles"] if stack not in row["copies"]
                     for path in row["copies"].values()} - set(shared)
        for path in entries.keys() & peer_only:
            require(path.startswith(domain) and entries[path].mode in ("100644", "100755"),
                    f"{stack}: invalid peer copy in source template: {path}")
            del entries[path]
    exact_paths({p for p in entries if p.startswith(domain)}, set(shared), stack + " ledger")
    if stack == "nuxt":
        top = listing(repo, source + ":doc")
        for name in (*DOCS, "contracts.manifest.json"):
            entries["doc/" + name] = top[name]
    else:
        top = "source.json" if stack == "flutter" else "manifest.json"
        selected = set(shared) | {"contracts/" + n for n in (*DOCS, top)}
        exact_paths(set(entries), selected | set(RETAINED[stack]), stack + " source template")
        entries = {p: entries[p] for p in sorted(selected)}
    for p, entry in entries.items():
        require(entry.mode in ("100644", "100755"), f"{stack}: non-regular source: {p}")
    contents = blobs(repo, entries.values())
    for path, expected in shared.items():
        require(digest(contents[entries[path].blob].replace(b"\r\n", b"\n")) == expected,
                f"{stack}: shared digest: {path}")
    return entries, contents


# 校验暂存提交 `contract-releases/<openapi>` 子树与源码包在路径、权限和 blob OID 上完全一致，并重新读取原始字节。
def verify_stage(repo, stack, stage, openapi, expected):
    subtree = commit(repo, stage) + ":contract-releases/" + openapi
    raw = listing(repo, subtree)
    exact_paths(set(raw), set(expected), stack + " staged")
    for path, entry in sorted(raw.items()):
        require(entry.mode == expected[path].mode, f"{stack}: staged mode: {path}")
        require(entry.blob == expected[path].blob, f"{stack}: staged blob: {path}")
    # Matching object IDs refer to the same local bytes; independently hash the raw pack too.
    return raw, blobs(repo, raw.values())


# 返回各栈由本校验器接管并净空重建的顶层契约目录名。
def domains(stack):
    return ("specifications", "doc") if stack == "nuxt" else ("contracts",)


# 通过 `git archive` 导出锁定源码树至临时目录，跳过契约域目录（仅保留 `RETAINED` 白名单文件），确保后续物化无历史残留。
def export_source(repo, source, target, stack):
    # Start with empty data roots. Historical doc archives are not verifier inputs.
    # Only the exact non-data paths above may survive in these namespaces.
    target.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "-C", str(repo), "-c", "core.autocrlf=false", "archive", "--format=tar", source],
                       env=ENV, stdout=archive, check=True)
        archive.seek(0)
        with tarfile.open(fileobj=archive) as tar:
            for member in tar:
                safe_path(member.name)
                if member.name.split("/")[0] in domains(stack) and member.name not in RETAINED[stack]:
                    continue
                require(member.isdir() or member.isfile(), f"unsupported archive entry: {member.name}")
                tar.extract(member, target, filter="data")


# 复核磁盘落盘文件的类型（普通文件）、POSIX 权限位以及逐字节内容是否与 Git 对象完全匹配。
def check_disk_file(root, path, entry, contents, label):
    dest = root / path
    mode = dest.lstat().st_mode
    require(stat.S_ISREG(mode) and stat.S_IMODE(mode) == int(entry.mode[-3:], 8),
            f"{label}: file type/mode: {path}")
    require(dest.read_bytes() == contents[entry.blob], f"{label}: bytes: {path}")


# 遍历已物化的契约目录树，确保不存在预期之外的多余子目录、缺失/多余文件或字节偏差。
def verify_materialized(root, stack, entries, contents):
    label = stack + " materialized"
    expected_dirs = {str(parent) for path in entries for parent in Path(path).parents if parent != Path(".")}
    files = set()
    pending = list(domains(stack))
    while pending:
        path = pending.pop()
        dest = root / path
        if stat.S_ISDIR(dest.lstat().st_mode):
            require(path in expected_dirs, f"{label}: extra directory: {path}")
            pending.extend(sorted((p.relative_to(root).as_posix() for p in dest.iterdir()), reverse=True))
        else:
            files.add(path)
    exact_paths(files, set(entries), label)
    for path, entry in sorted(entries.items()):
        check_disk_file(root, path, entry, contents, label)


# 从指定提交精确读取一组固定路径的普通文件条目与原始字节，用于校验保留文件与冻结门禁脚本。
def pinned_files(repo, source, paths):
    if not paths:
        return {}, {}
    entries = {}
    for row in git(repo, "ls-tree", "-rz", source, "--", *paths).split(b"\0"):
        if row:
            header, path = row.split(b"\t", 1)
            mode, kind, oid = header.decode("ascii").split()
            require(kind == "blob" and mode in ("100644", "100755"), "non-regular pinned source")
            entries[path.decode()] = Entry(mode, oid)
    exact_paths(set(entries), set(paths), "pinned source")
    return entries, blobs(repo, entries.values())


# 端到端校验流程：
# 1. 读取离线快照记录，逐栈校验源码包、可选暂存区与 OpenAPI 摘要；
# 2. 在临时目录物化四栈并复核落盘完整性与冻结门禁脚本树一致性；
# 3. 在剥离 `NODE_OPTIONS`/`NODE_PATH` 的洁净环境中运行 `contracts.mjs` 和 `parity.mjs`，返回结构化回执。
def validate(repo, record_commit, version, stages):
    record = json.loads(git(repo, "show", commit(repo, record_commit) + ":" + RECORD))
    require(record["schema"] == 1 and record["default"] == "225", "invalid offline fixture record")
    version = version or record["default"]
    require(version in record["versions"], "unknown contract snapshot")
    snapshot = record["versions"][version]
    openapi = snapshot["openapiSha256"]
    require(re.fullmatch("[0-9a-f]{64}", openapi), "invalid OpenAPI digest")
    pins = snapshot["stacks"]
    exact_paths(set(pins), set(STACKS), "record stacks")
    verifier = commit(repo, snapshot["verifier"])
    authority = commit(repo, pins["nuxt"]["source"])
    ledger = json.loads(git(repo, "show", authority + ":specifications/parity.json"))
    packs = {}
    receipt = {"record": record_commit, "version": version, "openapiSha256": openapi,
               "verifier": verifier, "stacks": {}}
    # 阶段一：仅在内存中基于本地 Git 对象校验四栈源码包与暂存包清单哈希及 OpenAPI 摘要。
    for stack in STACKS:
        pin = pins[stack]
        entries, contents = source_pack(repo, stack, pin, ledger)
        expected_hash = pin["manifestSha256"]
        require(manifest(entries, contents) == expected_hash, f"{stack}: source manifest digest")
        if stack in stages:
            entries, contents = verify_stage(repo, stack, stages[stack], openapi, entries)
            require(manifest(entries, contents) == expected_hash, f"{stack}: staged manifest digest")
        spec = ("doc/" if stack == "nuxt" else "contracts/") + DOCS[0]
        require(digest(contents[entries[spec].blob]) == openapi, f"{stack}: OpenAPI digest")
        packs[stack] = entries, contents
        source_tree = git(repo, "rev-parse", pin["source"] + "^{tree}").decode().strip()
        receipt["stacks"][stack] = {"source": pin["source"], "sourceTree": source_tree, "stage": stages.get(stack),
                                    "manifestSha256": expected_hash, "shared": pin["shared"],
                                    "files": len(entries)}
    # 阶段二：在临时工作区独占物化四栈源码，核验门禁脚本未被篡改后执行 Node 契约与一致性门禁。
    with tempfile.TemporaryDirectory(prefix="b11-contracts-") as tmp:
        root = Path(tmp)
        for stack, (entries, contents) in packs.items():
            target = root / stack
            source = pins[stack]["source"]
            export_source(repo, source, target, stack)
            for path, entry in entries.items():
                dest = target / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open("xb") as out:
                    out.write(contents[entry.blob])
                dest.chmod(int(entry.mode[-3:], 8))
            retained, retained_bytes = pinned_files(repo, source, RETAINED[stack])
            verify_materialized(target, stack, entries | retained, contents | retained_bytes)
        # 确保物化后的 `nuxt/scripts` 树与记录中冻结的 `verifier` 提交完全一致，防止门禁脚本被替换。
        require(git(repo, "rev-parse", verifier + ":scripts") == git(repo, "rev-parse", authority + ":scripts"),
                "verifier scripts tree differs from materialized source")
        modules, module_bytes = pinned_files(repo, verifier, GATE_MODULES)
        for path, entry in modules.items():
            check_disk_file(root / "nuxt", path, entry, module_bytes, "exported verifier")
        # 剔除 `NODE_OPTIONS` 与 `NODE_PATH`，防止外部预加载钩子或模块路径劫持 Node 门禁执行。
        node_env = {k: v for k, v in os.environ.items() if k not in ("NODE_OPTIONS", "NODE_PATH")}
        for script in GATES:
            run = subprocess.run(["node", script, "check", "--workspace-root", ".."], cwd=root / "nuxt",
                                 env=node_env, stdout=subprocess.PIPE, text=True, check=True)
            report = json.loads(run.stdout)
            require(report["operations"] == int(version), f"{script}: operation count")
            receipt[Path(script).stem] = {k: report[k] for k in ("operations", "sharedFiles", "sha256")
                                          if k in report}
    return receipt


# CLI 入口：校验运行环境（POSIX 且 Python >= 3.12，依赖 tar `filter="data"` 与权限位语义）并输出回执 JSON。
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--record-commit", required=True)
    parser.add_argument("--version", choices=("225", "230"))
    parser.add_argument("--stage", action="append", default=[], metavar="STACK=COMMIT")
    args = parser.parse_args()
    require(sys.version_info >= (3, 12) and os.name == "posix", "requires POSIX and Python >= 3.12")
    stages = {}
    for item in args.stage:
        stack, sep, ref = item.partition("=")
        require(sep and stack in STACKS and stack not in stages, "invalid or duplicate stage: " + stack)
        stages[stack] = ref
    print(json.dumps(validate(args.repo.resolve(), args.record_commit, args.version, stages), sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, TypeError, subprocess.CalledProcessError, tarfile.TarError) as error:
        print(f"contract snapshot: {error}", file=sys.stderr)
        sys.exit(1)
