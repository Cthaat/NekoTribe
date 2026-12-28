"""Run one Wave 4b checkpoint against pinned, fresh workspaces. Never changes existing labs."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

from matrix import git, pins, repo, require, root

mode, phase = sys.argv[1:]
require(mode in ('focused', 'full'), 'expected focused or full')
require(phase in ('prep', 'install', 'check'), 'expected prep, install or check')
work = root / mode
nuxt = work / 'nuxt'
log = work / 'logs'
peers = ('go', 'rust', 'flutter')
projects = {'nuxt': 'nuxt-dual', **{s: s + '-dual' for s in peers}}
if mode == 'focused':
    projects.update({'canonical/' + s: s + '-next' for s in peers})
    projects['canonical/nuxt'] = 'nuxt-dual'


def verify():
    for folder, key in projects.items():
        path = work / folder
        actual = git(path, 'log', '-1', '--format=%H %T').split()
        require(actual == pins[key] and not git(path, 'status', '--porcelain', '-uall'), folder)
        print('PIN', folder, *actual, flush=True)


def step(cwd, name, *argv):
    start = time.monotonic()
    with (log / (name + '.log')).open('xb') as stream:
        rc = subprocess.run(argv, cwd=cwd, stdout=stream, stderr=subprocess.STDOUT).returncode
    entry = dict(mode=mode, step=name, exit=rc, seconds=round(time.monotonic()-start, 3),
                 freeBytes=shutil.disk_usage(work).free)
    with (log / 'progress.jsonl').open('a') as stream:
        stream.write(json.dumps(entry) + '\n')
    print(json.dumps(entry), flush=True)
    if rc:
        sys.exit(rc if rc > 0 else 128-rc)
    return (log / (name + '.log')).read_text()


def prepare():
    work.mkdir()
    log.mkdir()
    (work / 'tmp').mkdir()
    for folder, key in projects.items():
        path = work / folder
        path.mkdir(parents=True)
        git(path, 'init', '--quiet')
        git(path, 'fetch', '--quiet', '--no-tags', '--depth=1', repo, pins[key][0])
        require(git(path, 'rev-parse', 'FETCH_HEAD^{tree}') == pins[key][1], folder)
        git(path, 'switch', '--quiet', '--detach', 'FETCH_HEAD')
    verify()
    if mode == 'focused':
        # ESM and esbuild both resolve modules in the parent. Keep both Nuxt trees pristine.
        package = json.loads((nuxt / 'package.json').read_text())
        deps = {'esbuild': package['devDependencies']['esbuild'], 'h3': package['dependencies']['h3']}
        (work / 'package.json').write_text(json.dumps(dict(private=True, dependencies=deps,
                                                         packageManager=package['packageManager'])))
        shutil.copyfile(nuxt / 'yarn.lock', work / 'yarn.lock')


def install():
    cwd = work if mode == 'focused' else nuxt
    require(not (cwd / 'node_modules').exists(), 'expected a fresh install')
    require(shutil.disk_usage(work).free >= (1 if mode == 'focused' else 10) * 2**30,
            'BLOCKED: insufficient disk before install')
    require(step(cwd, 'yarn', 'corepack', 'yarn', '--version').strip() == '1.22.22', 'wrong Yarn')
    args = ['corepack', 'yarn', 'install', '--frozen-lockfile']
    if mode == 'focused':
        args += ['--ignore-scripts', '--non-interactive']
    step(cwd, 'install', *args)
    require((cwd / 'yarn.lock').read_bytes() == (nuxt / 'yarn.lock').read_bytes(), 'lock changed')


def check():
    require((log / 'install.ok').is_file(), 'no verified install')
    for label, cwd in [('prestage', nuxt), ('canonical', work / 'canonical/nuxt')]:
        if label == 'canonical' and mode == 'full':
            continue  # Full canonical dependencies and regression belong in Phase 1, Stage B.
        data = json.loads(step(cwd, label + '-parity', 'node', 'scripts/parity.mjs', 'check',
                               '--workspace-root', '..'))
        expected = list(peers) if label == 'prestage' else []
        require(data['sharedFiles'] == 426 and sorted(data.get('prestaged', [])) == sorted(expected),
                'wrong peer selection')
        if expected:
            require(data['ready'] is False, 'prestaged peers cannot release')
        result = step(cwd, label + '-wave4', 'node', '--test', 'tests/schema-migrations.test.mjs',
                      'tests/wave4-feedback-and-b31-oracle.test.mjs')
        print(label, *result.splitlines()[-9:], sep='\n', flush=True)
        for item in ['# tests 31', '# pass 31', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0']:
            require(item in result.splitlines(), label + ' unexpected test summary: ' + item)


os.environ.update(TMPDIR=str(work / 'tmp'), YARN_CACHE_FOLDER=str(work / 'cache'),
                  COREPACK_HOME=str(work / 'corepack'), COREPACK_ENABLE_DOWNLOAD_PROMPT='0')
if phase == 'prep':
    prepare()
else:
    verify()
    try:
        (install if phase == 'install' else check)()
    finally:
        verify()
(log / (phase + '.ok')).touch(exist_ok=False)
print(mode, phase, 'PASS', 'bytes free', shutil.disk_usage(work).free)
