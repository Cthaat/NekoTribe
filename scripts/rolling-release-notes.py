# 滚动发布（`rolling-latest`）说明正文更新工具。
# 从标准输入读取现有 Release 正文，针对指定平台（`nuxt`/`go`/`rust`/`flutter`）在 `## 当前构建源码提交` 区块内
# 幂等写入或替换对应的 40 位提交链接，并将更新后的全文写回标准输出供 CI 更新 Release 描述。
"""Update one platform's build provenance in the rolling release description."""

import argparse
import re
import sys


# 平台 CLI 标识到 Release 正文展示名称及默认分支名的映射。
STACKS = {
    "nuxt": ("Nuxt", "master"),
    "go": ("Go", "codex/go"),
    "rust": ("Rust", "Rust"),
    "flutter": ("Flutter", "Flutter"),
}
HEADING = "## 当前构建源码提交"


# 在滚动发布正文中更新单个栈的构建来源提交记录：
# - 严格校验 40 位小写十六进制 SHA；
# - 区块不存在时在文末新建；兼容历史带 `（YYYY-MM-DD）` 日期后缀的标题并归一化为无日期标题；
# - 若存在重复区块或同一栈出现多行记录则报错，防止静默损坏发布说明。
def update_notes(body, stack, sha, repository_url):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Expected the full commit SHA of the uploaded build")
    name, branch = STACKS[stack]
    prefix = f"- {name} (`{branch}`) — "
    row = f"{prefix}[{sha}]({repository_url}/commit/{sha})"
    lines = body.splitlines(keepends=True)
    headings = [
        i for i, line in enumerate(lines)
        if re.fullmatch(HEADING + r"(?:（\d{4}-\d{2}-\d{2}）)?", line.rstrip("\r\n"))
    ]
    if not headings:
        return body.rstrip("\r\n") + ("\n\n" if body.strip() else "") + f"{HEADING}\n\n{row}\n"
    if len(headings) != 1:
        raise ValueError("Multiple build provenance sections in rolling release notes")
    start = headings[0]
    lines[start] = HEADING + "\n"
    # 定位下一处一级或二级标题作为当前源码提交区块的边界，避免跨区块误匹配。
    end = next((i for i in range(start + 1, len(lines)) if re.match(r"^#{1,2}\s", lines[i])), len(lines))
    matches = [i for i in range(start + 1, end) if lines[i].startswith(prefix)]
    if len(matches) > 1:
        raise ValueError(f"Multiple build provenance rows for {name}")
    if matches:
        lines[matches[0]] = row + "\n"
    else:
        lines.insert(start + 1, "\n" + row + "\n")
    return "".join(lines)


# CLI 入口：按管道过滤器模式从 stdin 读取正文、输出更新后的正文至 stdout。
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stack", choices=STACKS)
    parser.add_argument("sha")
    parser.add_argument("repository_url")
    args = parser.parse_args()
    sys.stdout.write(update_notes(sys.stdin.read(), args.stack, args.sha, args.repository_url))
