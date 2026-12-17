# 四栈（Nuxt / Go / Rust / Flutter）稳定版本发布提案生成与发布工作流触发脚本。
# - 默认模式（`prepare`）：解析最新稳定版 Release 记载的四栈基准提交，比对各源码分支新增提交并按 Conventional Commits 推导下一版本号，
#   生成 `.github/release-plan.json`、PR 描述文件及 `GITHUB_OUTPUT` 变量。
# - 发布模式（`--publish`）：校验已合并的发布计划严格递增且基线未落后，调用 `gh workflow run release.yml` 固定四栈 SHA 触发构建与发布。
"""Prepare one version PR from the four source branches since the latest stable release."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess


# 四个源码栈到远端主开发分支的映射及发布计划文件位置。
BRANCHES = {"Nuxt": "master", "Go": "codex/go", "Rust": "Rust", "Flutter": "Flutter"}
PLAN = Path(".github/release-plan.json")
SHA = r"[0-9a-f]{40}"


# 执行只读 git 命令并返回去除首尾空白的标准输出。
def git(*args):
    return subprocess.check_output(["git", *args], encoding="utf-8").strip()


# 校验并拆解稳定版语义化标签（`vX.Y.Z`，拒绝前导零和预发布后缀），返回 `(major, minor, patch)` 元组。
def version_parts(tag):
    if not re.fullmatch(r"v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}", tag):
        raise ValueError(f"Expected a stable release tag, got {tag}")
    return tuple(map(int, tag[1:].split(".")))


# 从最新稳定版 Release 说明文本中提取四栈各自唯一对应的 40 位源码提交 SHA。
def published_sources(notes):
    sources = {}
    for stack in BRANCHES:
        matches = re.findall(rf"^- {stack} — \[({SHA})\]\(", notes, re.MULTILINE)
        if len(matches) != 1:
            raise ValueError(f"Expected one published source commit for {stack}")
        sources[stack] = matches[0]
    return sources


# 比对上次稳定版基准提交与当前四栈分支最新提交，推导下一稳定版本号并组装发布计划与 PR 正文。
# 若四个栈均无有效新提交则返回 `None`；任一栈出现非祖先关系（历史被强制改写）时直接报错中止。
def propose(latest, sources, heads, repo_url):
    major, minor, patch = version_parts(latest)
    breaking = feature = False
    rows = []
    for stack, base in sources.items():
        head = heads[stack]
        # 强制要求上次发布提交必须是当前分支头的祖先，防止回退或错指分支。
        subprocess.run(["git", "merge-base", "--is-ancestor", base, head], check=True)
        # Exclude the proposal file so merging a release PR cannot start a release cycle.
        messages = git("log", "--first-parent", "--format=%B%x00", f"{base}..{head}",
                       "--", ".", ":(exclude).github/release-plan.json")
        if not messages:
            continue
        # 按 Conventional Commits 规则识别破坏性变更（`!:` / `BREAKING CHANGE:`）与新增特性（`feat:`）。
        breaking |= bool(re.search(r"^(?:[\w-]+(?:\([^\n)]*\))?!:|BREAKING[ -]CHANGE:)", messages, re.M))
        feature |= bool(re.search(r"^feat(?:\([^\n)]*\))?:", messages, re.M))
        link = f"{repo_url}/compare/{base}...{head}"
        rows.append(f"- {stack} · [查看 {messages.count(chr(0))} 个提交]({link})")
    if not rows:
        return None
    # 遵循 SemVer 优先级：破坏性变更升主版本 > 特性升次版本 > 其余修补升修订号。
    if breaking:
        version = f"v{major + 1}.0.0"
    elif feature:
        version = f"v{major}.{minor + 1}.0"
    else:
        version = f"v{major}.{minor}.{patch + 1}"
    plan = {"version": version, "previous": latest, "sources": heads}
    body = (f"合并此 PR 将使用下列四栈源码快照构建 **{version}**，并在资产校验通过后发布独立的 GitHub Release。\n\n"
            f"自 [{latest}]({repo_url}/releases/tag/{latest}) 以来的变更\n\n" + "\n".join(rows) + "\n")
    return plan, body


# 校验已合并的发布计划并调度 `release.yml` 正式发布工作流。
# 若目标版本等于最新已发布标签则幂等跳过；若基准版本已漂移则拒绝发布以避免覆盖或漏发。
def publish(repo, latest_tag, plan):
    version = plan["version"]
    if version_parts(version) <= version_parts(plan["previous"]):
        raise ValueError("A release must advance the stable version")
    if version == latest_tag:
        print(f"{version} is already published.")
        return
    if plan["previous"] != latest_tag:
        raise ValueError("The proposal was based on a different stable version")
    args = ["gh", "workflow", "run", "release.yml", "--repo", repo, "--ref", "master",
            "-f", f"version={version}", "-f", "prerelease=false"]
    # 逐一校验四栈提交哈希格式，防止无效 ref 传入发布流水线。
    for stack in BRANCHES:
        sha = plan["sources"][stack]
        if not re.fullmatch(SHA, sha):
            raise ValueError(f"Invalid {stack} source commit")
        args.extend(["-f", f"{stack.lower()}_ref={sha}"])
    subprocess.run(args, check=True)


# 准备新的发布提案：若仓库中已有高于当前最新标签的待发布计划，则等待该次发布完成后再生成下一次提案。
def prepare(repo, latest):
    tag = latest["tag_name"]
    last_plan = json.loads(PLAN.read_text(encoding="utf-8")) if PLAN.exists() else None
    if last_plan and version_parts(last_plan["version"]) > version_parts(tag):
        print(f"Waiting for the merged release {last_plan['version']} to finish.")
    else:
        sources = published_sources(latest["body"])
        heads = {stack: git("rev-parse", f"origin/{branch}") for stack, branch in BRANCHES.items()}
        proposal = propose(tag, sources, heads, f"{os.environ['GITHUB_SERVER_URL']}/{repo}")
        if proposal:
            plan, body = proposal
            PLAN.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
            Path(os.environ["RUNNER_TEMP"], "release-pr.md").write_text(body, encoding="utf-8")
            # 将提议版本号写入 GitHub Actions step output，供后续建 PR 步骤引用。
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as outputs:
                print(f"version={plan['version']}", file=outputs)
        else:
            print(f"No unreleased changes after {tag}.")


# CLI 入口：读取 `GITHUB_REPOSITORY` 并查询最新 Release，根据 `--publish` 分派发布或提案准备流程。
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    repo = os.environ["GITHUB_REPOSITORY"]
    latest = json.loads(subprocess.check_output(["gh", "api", f"repos/{repo}/releases/latest"]))
    if args.publish:
        publish(repo, latest["tag_name"], json.loads(PLAN.read_text(encoding="utf-8")))
    else:
        prepare(repo, latest)
