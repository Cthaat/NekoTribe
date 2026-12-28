"""Independent, offline-after-prep verification for the R10+ contract rollout. Python 3.11."""
import itertools
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

os.umask(0o077)
root = Path(os.environ['LAB']).resolve(strict=True)
pins = json.loads(Path(__file__).with_name('pins.json').read_text(encoding='utf-8'))
peers = ('go', 'rust', 'flutter')
repo = 'https://github.com/Cthaat/NekoTribe.git'
trees = root / 'trees'
logdir = root / 'logs'
os.environ['GIT_TERMINAL_PROMPT'] = '0'


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def git(cwd, *args):
    return subprocess.check_output(['git', '--no-optional-locks', *args], cwd=cwd, text=True).strip()


def check_pins():
    for name, pin in pins.items():
        path = trees / name
        actual = git(path, 'log', '-1', '--format=%H %T').split()
        require(actual == pin and not git(path, 'status', '--porcelain', '-uall'), 'dirty or unexpected ' + name)
        print('PIN', name, *actual, flush=True)


def prepare():
    trees.mkdir()
    logdir.mkdir()
    for name, (head, tree) in pins.items():
        path = trees / name
        path.mkdir()
        git(path, 'init', '--quiet')
        git(path, 'fetch', '--quiet', '--no-tags', '--depth=1', repo, head)
        require(git(path, 'rev-parse', 'FETCH_HEAD^{tree}') == tree, name)
        git(path, 'switch', '--quiet', '--detach', 'FETCH_HEAD')
    check_pins()


def files(path):
    rows = git(path, 'ls-tree', '-r', 'HEAD').splitlines()
    return {p: meta for meta, p in (row.split('\t', 1) for row in rows)}


def project(stack):
    # Reconstruct the expected post-switch file set only. No merge, ref update or registry rewrite.
    old, dual, nxt = (trees / (stack + '-' + k) for k in ('old', 'dual', 'next'))
    a, b, c = map(files, (old, dual, nxt))
    delta = {p for p in a.keys() | b.keys() if a.get(p) != b.get(p)}
    lexical = 'contracts/requirements/group-document-lexical-v1.json'
    expected = {'.gitleaksignore', lexical}
    expected.update('contracts/r10plus/' + p.name for p in (dual / 'contracts/r10plus').glob('*-schema-catalog.json'))
    require(delta == expected and len(delta) == (20 if stack == 'flutter' else 25), 'unexpected pre-stage delta')
    for p in delta:
        require(c.get(p) in (a.get(p), b.get(p)), 'overlap: ' + p)
        if p.startswith('contracts/r10plus/'):
            require(b[p] == c[p.replace('contracts/r10plus/', 'contracts/requirements/')], 'catalog mismatch: ' + p)
    require(b[lexical] == c[lexical], 'lexical mismatch')
    target = root / ('projected-' + stack)
    shutil.copytree(nxt, target, symlinks=True,
                    ignore=lambda path, names: {'.git', '.gitleaksignore'} if Path(path) == nxt else set())
    shutil.copy2(dual / '.gitleaksignore', target / '.gitleaksignore')
    shutil.copytree(dual / 'contracts/r10plus', target / 'contracts/r10plus')
    return target


def workspace(key, nuxt, components):
    folder = root / key
    folder.mkdir()
    for name, path in [('nuxt', trees / ('nuxt-' + nuxt)), *zip(peers, components, strict=True)]:
        (folder / name).symlink_to(path, target_is_directory=True)
    return folder


def run(folder, label, args, expected=None):
    path = logdir / (folder.name + '-' + label + '.log')
    start = time.monotonic()
    with path.open('xb') as output:
        task = subprocess.run(['node', *args], cwd=folder / 'nuxt', stdout=output, stderr=subprocess.STDOUT)
    content = path.read_text(encoding='utf-8')
    ok = task.returncode == 0 if not expected else task.returncode == 1 and expected in content
    result = dict(step=path.stem, exit=task.returncode, expected=1 if expected else 0,
                  matched=ok, seconds=round(time.monotonic() - start, 3), log=str(path))
    print(json.dumps(result), flush=True)
    with (root / 'progress.jsonl').open('a', encoding='utf-8') as stream:
        stream.write(json.dumps(result) + '\n')
    if not ok:
        print(content[-1300:], file=sys.stderr)
        raise RuntimeError(path.name)
    return content


def command(folder, script='parity', action='check'):
    return ['scripts/' + script + '.mjs', action, '--workspace-root', str(folder)]


def check_case(key, nuxt, components, staged):
    folder = workspace(key, nuxt, components)
    run(folder, 'contracts', command(folder, 'contracts'))
    status = json.loads(run(folder, 'parity', command(folder)))
    require(status['sharedFiles'] == (425 if nuxt == 'old' else 426), key + ' shared count')
    require(sorted(status.get('prestaged', [])) == sorted(staged), key + ' staged peers')
    if staged:
        require(not status['ready'], 'transitional status is not release-ready')
    print('CASE', key, 'prestaged', staged, flush=True)


def matrix():
    check_pins()
    projected = {stack: project(stack) for stack in peers}
    for flags in itertools.product((0, 1), repeat=3):
        bits = ''.join(map(str, flags))
        selected = list(zip(peers, flags, strict=True))
        check_case('before-' + bits, 'old',
                   [trees / (s + ('-dual' if on else '-old')) for s, on in selected], [])
        check_case('switch-' + bits, 'dual',
                   [projected[s] if on else trees / (s + '-dual') for s, on in selected],
                   [s for s, on in selected if not on])
    check_case('final-canonical', 'dual', [trees / (s + '-next') for s in peers], [])
    check_pins()
    print('MATRIX 17/17')

def negative():
    check_pins()
    final = [trees / (s + '-next') for s in peers]
    pre = [trees / (s + '-dual') for s in peers]
    before = workspace('control-original', 'next', [trees / (s + '-old') for s in peers])
    run(before, 'reject', command(before), 'group-document-lexical-v1.json')
    # sync-shared forbids symlinked project directories. Use real scratch trees
    # so the expected refusal comes from the transition guard itself.
    gate = root / 'control-guards'
    gate.mkdir()
    for stack in ('nuxt', *peers):
        shutil.copytree(trees / (stack + '-dual'), gate / stack, symlinks=True)
    run(gate, 'release', command(gate, action='release'), 'Cannot release a prestaged')
    # This path is already synchronized. A writable sync must still be rejected.
    run(gate, 'sync', command(gate, action='sync-shared') +
        ['--shared', 'specifications/requirements/group-document-lexical-v1.json'], 'Cannot sync a prestaged')
    count = 3
    for stack in peers:
        missing = workspace('control-no-pre-' + stack, 'dual',
                            [trees / (s + ('-old' if s == stack else '-next')) for s in peers])
        run(missing, 'reject', command(missing), 'group-document-lexical-v1.json')
        count += 1
    for kind in ('runtime', 'staged', 'missing', 'extra', 'lexical', 'unknown', 'after'):
        # Only isolated throwaway copies are mutated. The twelve fixed repositories remain untouched.
        dst = root / ('fixture-' + kind)
        shutil.copytree(final[0] if kind == 'after' else pre[0], dst, symlinks=True)
        staged = dst / 'contracts/r10plus'
        if kind == 'after':
            shutil.copytree(pre[0] / 'contracts/r10plus', staged)
        name = 'two-factor-schema-catalog.json'
        canonical = dst / 'contracts/requirements' / name
        error = 'Modified R10+ prestage'
        if kind in ('runtime', 'after'):
            canonical.write_text('{}', encoding='utf-8')
            if kind == 'after':
                error = 'Shared copy mismatch: go'
        elif kind == 'staged':
            (staged / name).write_text('{}', encoding='utf-8')
        elif kind == 'missing':
            (staged / name).rename(dst / 'held-copy.json')
        elif kind == 'extra':
            (staged / 'extra.json').write_text('{}', encoding='utf-8')
            error = 'Incomplete R10+ catalog set'
        elif kind == 'lexical':
            (dst / 'contracts/requirements/group-document-lexical-v1.json').write_text('{}', encoding='utf-8')
        elif kind == 'unknown':
            # Stage the same files on a different HEAD. A directory alone cannot opt a tree in.
            dst = root / 'fixture-unknown-base'
            shutil.copytree(trees / 'go-old', dst, symlinks=True)
            shutil.copytree(staged, dst / 'contracts/r10plus')
            rel = 'contracts/requirements/group-document-lexical-v1.json'
            shutil.copy2(pre[0] / rel, dst / rel)
            error = 'Shared copy mismatch: go'
        case = workspace('control-' + kind, 'dual', [dst, *final[1:]])
        run(case, 'reject', command(case), error)
        count += 1
    check_pins()
    print('NEGATIVE', count, 'expected rejections')


if __name__ == '__main__':
    {'prep': prepare, 'matrix': matrix, 'negative': negative}[sys.argv[1]]()
