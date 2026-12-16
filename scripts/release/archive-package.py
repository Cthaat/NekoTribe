# 发布包 ZIP 归档与校验和生成脚本。
# 将构建好的发布目录打包为 ZIP、执行全成员 CRC 完整性自检，
# 并生成与 `sha256sum` 格式兼容的 `.zip.sha256` 校验文件供 CI 发布产物校验。

import hashlib
import sys
from pathlib import Path
from shutil import make_archive
from zipfile import ZipFile


# 将 `package` 目录压缩至 `output/<package.name>.zip`，校验压缩包完整性并写出 SHA-256 摘要。
def archive_package(package: Path, output: Path) -> None:
    output.mkdir(exist_ok=True)
    # 以父目录为 root_dir、包目录名为 base_dir，确保解压后保留顶层版本目录而不散落文件。
    archive = Path(make_archive(str(output / package.name), "zip", root_dir=package.parent, base_dir=package.name))

    # 全量校验 ZIP 内所有成员的头部与 CRC，避免产出损坏的发布归档。
    with ZipFile(archive) as zipped:
        damaged = zipped.testzip()
        if damaged is not None:
            raise RuntimeError(f"Damaged ZIP member: {damaged}")

    # 按 1 MiB 分块流式计算 SHA-256，控制大发布包校验时的内存占用；以 ASCII + LF 输出标准格式。
    digest = hashlib.sha256()
    with archive.open("rb") as contents:
        for chunk in iter(lambda: contents.read(1024 * 1024), b""):
            digest.update(chunk)
    archive.with_suffix(".zip.sha256").write_text(
        f"{digest.hexdigest()}  {archive.name}\n", encoding="ascii", newline="\n"
    )


# CLI 入口：要求显式传入待归档目录与输出目录两个参数。
if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: python scripts/release/archive-package.py PACKAGE_DIR OUTPUT_DIR")
    archive_package(Path(sys.argv[1]), Path(sys.argv[2]))
