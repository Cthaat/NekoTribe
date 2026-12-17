# 多技术栈发版产物组装脚本：校验各平台单包 ZIP 的 SHA-256、路径安全与必选文件清单后，
# 按技术栈（nuxt/go/rust/flutter）合成为对外分发的 NekoTribe-<version>-<stack>.zip 并附带 README.txt。
# 包含 flutter 时额外提取独立 Windows 安装包与 Android APK；全量组装时输出 SHA256SUMS.txt 与产物校验表。
"""Combine verified platform artifacts into the public per-stack ZIPs."""

import argparse
import copy
import hashlib
import re
from pathlib import Path
from shutil import copyfileobj
from zipfile import ZIP_DEFLATED, ZipFile


# 各技术栈发版包布局映射：{源平台单包前缀 -> 合包内目标平台子目录名}
LAYOUT = {
    "nuxt": {"nuxt-node-windows-x64": "windows-x64", "nuxt-node-linux-x64": "linux-x64"},
    "go": {"native-go-windows-x64": "windows-x64", "native-go-linux-x64": "linux-x64"},
    "rust": {"native-rust-windows-x64": "windows-x64", "native-rust-linux-x64": "linux-x64"},
    "flutter": {"flutter-windows-x64": "windows", "flutter-android": "android", "flutter-web": "web"},
}

# 写入每个技术栈发版包根目录 README.txt 的部署与启动说明文本
INSTRUCTIONS = {
    "nuxt": (
        "Choose windows-x64 or linux-x64. Install Node.js 22 and Oracle/Redis as described in the README.\n"
        "Copy .env.example to .env and set the production values. Apply the schema with "
        "node scripts/migrate-db.mjs --apply. Start with start.cmd or bash start.sh.\n"
    ),
    "go": (
        "Choose windows-x64 or linux-x64. Install Node.js 22 to use the launchers. "
        "Prepare the shared Oracle schema and Redis.\n"
        "Copy env.example to .env and configure dependencies. Start with start.cmd or bash start.sh.\n"
    ),
    "rust": (
        "Choose windows-x64 or linux-x64. Install Node.js 22 to use the launchers and Oracle Instant Client "
        "for database access. Prepare the shared Oracle schema and Redis.\n"
        "Copy env.example to .env and configure dependencies. Start with start.cmd or bash start.sh.\n"
    ),
    "flutter": (
        "Windows: Run the installer in windows/ or launch portable/nekotribe.exe inside that directory.\n"
        "Android: Open the signed APK in android/ and allow installation from your file manager when prompted.\n"
        "Set a reachable NekoTribe backend address in the app.\n"
        "Web: See web/README.md to configure the backend and serve web/site/ over HTTP(S).\n"
    ),
}

# 各技术栈对应的主开发分支名（用于 README 源码链接）及 Flutter 独立安装包文件名模板
BRANCHES = {"nuxt": "master", "go": "codex/go", "rust": "Rust", "flutter": "Flutter"}
FLUTTER_INSTALLERS = {
    "windows": "NekoTribe-{version}-windows-x64-setup.exe",
    "android": "NekoTribe-{version}-android.apk",
}


# 流式计算文件 SHA-256 十六进制摘要，避免大体积发版包一次性加载进内存
def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


# 校验单个平台来源 ZIP 并将其条目安全复制到目标合包的 <platform>/ 子目录下：
# 1) 核对同源 .zip.sha256；2) 校验顶级目录前缀与防路径穿越/重名；3) 确认所有必选非空文件均存在。
def copy_platform(source, destination, platform, required):
    expected = source.with_suffix(".zip.sha256").read_text(encoding="ascii").split()
    if expected != [sha256(source), source.name]:
        raise ValueError(f"Invalid checksum: {source}")

    files = set()
    members = set()
    with ZipFile(source) as archive:
        for entry in archive.infolist():
            root, _, tail = entry.filename.partition("/")
            parts = tail.removesuffix("/").split("/")
            # 强制要求包内条目位于与源 ZIP 同名的单根目录下，且不含非法相对段、反斜杠或盘符
            if root != source.stem or not entry.filename.startswith(f"{root}/"):
                raise ValueError(f"Invalid package root in {source}: {entry.filename}")
            if tail and any(part in ("", ".", "..") or "\\" in part or ":" in part for part in parts):
                raise ValueError(f"Invalid package member in {source}: {entry.filename}")
            name = f"{platform}/{tail}"
            if name in members:
                raise ValueError(f"Duplicate package member: {name}")
            members.add(name)
            # 浅拷贝 ZipInfo 以保留原文件权限位与时间戳，仅改写目标包内路径
            target = copy.copy(entry)
            target.filename = name
            if entry.is_dir():
                destination.writestr(target, b"")
                continue

            # 仅统计字节数大于 0 的文件，防止空占位文件绕过必选产物检查
            if entry.file_size:
                files.add(tail)
            with archive.open(entry) as reader, destination.open(target, "w") as writer:
                copyfileobj(reader, writer)

    missing = required - files
    if missing:
        raise ValueError(f"Incomplete platform package {source.name}: {sorted(missing)}")


# 返回指定技术栈与目标平台发版包必须包含的核心非空文件相对路径集合
def required_files(stack, platform, version):
    if stack == "nuxt":
        return {"start.cmd", "start.sh", ".env.example", "nuxt-package.json",
                "scripts/migrate-db.mjs", ".output/server/index.mjs"}
    if stack in ("go", "rust"):
        executable = f"nekotribe-{stack}" + (".exe" if platform == "windows-x64" else "")
        return {"start.cmd", "start.sh", "env.example", "native-package.json", executable}
    if platform == "windows":
        return {FLUTTER_INSTALLERS[platform].format(version=version), "portable/nekotribe.exe",
                "portable/flutter_windows.dll", "portable/data/flutter_assets/AssetManifest.bin"}
    if platform == "android":
        return {FLUTTER_INSTALLERS[platform].format(version=version)}
    return {"site/index.html", "site/assets/assets/config/app_config.json", "site/main.dart.js",
            "site/canvaskit/canvaskit.wasm", "configure-web.mjs", "nginx.conf.example"}


# 组装单个技术栈的公开 ZIP：先排他写入临时文件并经 testzip() 校验 CRC 完整性，通过后再原子替换目标路径
def assemble(stack, version, source, output):
    path = output / f"NekoTribe-{version}-{stack}.zip"
    temporary = path.with_suffix(".zip.tmp")
    try:
        with ZipFile(temporary, "x", compression=ZIP_DEFLATED) as bundle:
            for stem, platform in LAYOUT[stack].items():
                copy_platform(source / f"{stem}-{version}.zip", bundle, platform,
                              required_files(stack, platform, version))
            bundle.writestr(
                "README.txt",
                f"NekoTribe {version} — {stack}\n\n{INSTRUCTIONS[stack]}\n"
                f"https://github.com/Cthaat/NekoTribe/tree/{BRANCHES[stack]}\n",
            )
        with ZipFile(temporary) as bundle:
            if damaged := bundle.testzip():
                raise ValueError(f"Invalid archive member: {damaged}")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return path


# 从已通过完整性校验的 Flutter 合包中原子提取独立 Windows 安装程序与 Android APK 到输出目录
def extract_installers(archive, version, output):
    paths = []
    with ZipFile(archive) as bundle:
        for platform, pattern in FLUTTER_INSTALLERS.items():
            name = pattern.format(version=version)
            path = output / name
            temporary = path.with_suffix(path.suffix + ".tmp")
            try:
                with bundle.open(f"{platform}/{name}") as reader, temporary.open("xb") as writer:
                    copyfileobj(reader, writer)
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)
            paths.append(path)
    return paths


# CLI 入口：校验版本号格式后执行单栈或全量组装，打印 Markdown 产物表并在全量模式下输出 SHA256SUMS.txt
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--stack", choices=LAYOUT)
    args = parser.parse_args()
    # 严格限制版本号字符集，防止生成 ZIP 文件名时注入路径分隔符或特殊字符
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", args.version):
        parser.error("invalid version")
    args.output.mkdir(parents=True, exist_ok=True)

    stacks = [args.stack] if args.stack else sorted(LAYOUT)
    bundles = {stack: assemble(stack, args.version, args.source, args.output) for stack in stacks}
    paths = list(bundles.values())
    if "flutter" in bundles:
        paths.extend(extract_installers(bundles["flutter"], args.version, args.output))

    lines = []
    for path in paths:
        digest = sha256(path)
        lines.append(f"{digest}  {path.name}\n")
        print(f"| {path.name} | {path.stat().st_size} | `{digest}` |")
    # 仅在全量组装所有栈时写出汇总 SHA256SUMS.txt，避免单栈模式覆盖或产出残缺清单
    if not args.stack:
        (args.output / "SHA256SUMS.txt").write_text("".join(lines), encoding="ascii", newline="\n")


if __name__ == "__main__":
    main()
