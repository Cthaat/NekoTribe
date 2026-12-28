import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

// Exact *trees*, since GitHub's temporary merge and the final merge have different commits.
// Never select a schema by branch name, environment variable, or the existence of a second copy.
const prestaged = {
  go: '1b37a5cd5d32119ead85ac8d844d6d7560189e41',
  rust: '8c70b321fd01fca306c3025f570dcef050b220a6',
  flutter: 'ddda68f25dc5f163a10c912222872df8f0f76005'
};

// Original 112-step catalog bytes from the pre-transition Nuxt registry (afea519f).
const previous = new Map([
  ['ai-conversation-schema-catalog.json', '7db0d91916918f1e923ab3012c0c376608b741ab6649873b918d4a9cb94d83f1'],
  ['ai-skill-schema-catalog.json', '986033367995e7b130f2ba593adf76294501a12cbd4f15b862ffac5a637269f7'],
  ['ai-user-provider-schema-catalog.json', '95187a0d3e0b925914b2537096b61623bab5879c9015e7381a9f1fd233b7428b'],
  ['b31-persistence-schema-catalog.json', 'c87113cb8cc96cb80bd25fd92ac4bf7600ba10d79560768691664ad1e6e133a4'],
  ['bookmark-collections-schema-catalog.json', '76bc6488887d699a1838a79ca3c160abfa6b28e8ec1623f3fbba428a7f335bbc'],
  ['call-history-schema-catalog.json', '6baaa83a2ab87ae2baaa8ac4a35ede2bf960ae53f97a297737888cca4b7b7b86'],
  ['chat-threads-schema-catalog.json', '8cfb7415e33b90b42247f6a1bcd16fe95fd4cd68c76aa49db30b6e8b9567adf9'],
  ['direct-message-extras-schema-catalog.json', '3b7929d617af834bc0a6326803618840223940bc9c4ec21f2dd12df48bce8129'],
  ['github-oauth-schema-catalog.json', '943c39ecc3f447b6fae83a8953bc9f059034e6c464a606c7ba64bf23c042eac1'],
  ['global-search-schema-catalog.json', '3432ae03f585d1fbeff51ab3bcc0672cca75a56b4b47d6b8428c04d9f3a18793'],
  ['group-post-bookmarks-schema-catalog.json', '1bc4a91192af3f5a96a19c5b43631dc1759f1fecbd804506f348f0fe20a8eb1a'],
  ['media-multipart-schema-catalog.json', 'cb2d5583235bc3764644fe7ae6be5aad92519b18895b224873362f8700029777'],
  ['media-schema-catalog.json', '3ca6b125173380f76273f570fd6a1b491d61fa70e8f1526ed7b84652d65fe671'],
  ['passkey-auth-schema-catalog.json', '1a817d7f8f78abadc608e89137077138e4bd011d885eb256790e30d652e25bc7'],
  ['post-drafts-schema-catalog.json', 'eb49f11d7cde96782f53b13b49d7cb5c3d11bceeda326ee68b9640170408ff8f'],
  ['post-markdown-schema-catalog.json', 'd4d5d7d30cf2d7fe0997b004b4297ac1372d56c2bfbd6263c9322b85277c14a0'],
  ['post-polls-schema-catalog.json', '8596c33c2c53142387b578b8c99ddfe26aa7dea5709cdde8725d35c7ea647cbf'],
  ['post-revisions-schema-catalog.json', '38e279269231852eb5a60bedfab93442551f435adbfa9c7dd1130341bf47ff6d'],
  ['profile-pinned-post-schema-catalog.json', '3bdca4415fb9cc9cf01bbb4fc819c77842f77d4d23594ccb5b35861453e063d3'],
  ['two-factor-schema-catalog.json', '3255401f96fbeca861b32d3681dc4f37603e035f710a714a451fcad245aebb38'],
  ['ui-preferences-schema-catalog.json', '7d8d5fc66036b6b20c7ea97c40193d400a3ed43a9866f6f2862eac639ebba933'],
  ['user-feedback-schema-catalog.json', 'a09e232673fa4436f6e5558f54f89e2089025d0aec2a464141e8f37f58f5d514'],
  ['user-settings-schema-catalog.json', '533d70efba7f21945a1436d3ac697b29555765b6c7191fa0351a7b6a3eefcf66']
]);

function isPrestaged(root, stack) {
  if (!lstatSync(resolve(root, 'contracts/r10plus'), { throwIfNoEntry: false }) ||
      !lstatSync(resolve(root, '.git'), { throwIfNoEntry: false })) return false;
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '--no-replace-objects', ...args],
    { cwd:root, encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trim();
  if (git('rev-parse', 'HEAD^{tree}') !== prestaged[stack]) return false;
  if (realpathSync.native(git('rev-parse', '--show-toplevel')) !== realpathSync.native(root)) {
    throw new Error('Incorrect R10+ checkout: ' + stack);
  }
  try {
    git('diff', '--quiet', '--no-ext-diff', 'HEAD', '--');
  } catch {
    throw new Error('Modified R10+ prestage: ' + stack);
  }
  return true;
}

// The caller verifies both the old runtime file and the new registered copy.
// All other paths and all other trees retain the ordinary canonical checksum.
export function r10Transitions(workspace, entries, release) {
  const result = new Map();
  if (!workspace) return result;
  for (const stack of Object.keys(prestaged)) {
    const root = resolve(workspace, stack);
    if (!isPrestaged(root, stack)) continue;
    if (release) throw new Error('Cannot release a prestaged R10+ stack: ' + stack);
    const lexical = entries.find(entry => entry?.source?.path === 'specifications/requirements/group-document-lexical-v1.json');
    if (lexical?.copies?.[stack] !== 'contracts/requirements/group-document-lexical-v1.json') {
      throw new Error('Missing R10+ lexical registration: ' + stack);
    }
    const expected = new Map();
    for (const entry of entries) {
      const path = entry?.copies?.[stack];
      if (!path || typeof path !== 'string') continue;
      const name = path.slice('contracts/requirements/'.length);
      if (path !== 'contracts/requirements/' + name || !previous.has(name)) continue;
      if (entry.source?.path !== 'specifications/requirements/' + name || expected.has(path)) {
        throw new Error('Invalid R10+ catalog mapping: ' + path);
      }
      expected.set(path, { path:'r10plus/' + name, previous:previous.get(name) });
    }
    const dir = resolve(root, 'contracts/r10plus');
    if (lstatSync(resolve(root, 'contracts')).isSymbolicLink() || lstatSync(dir).isSymbolicLink()) {
      throw new Error('Invalid R10+ catalog directory: ' + stack);
    }
    const files = readdirSync(dir, { withFileTypes:true });
    if (expected.size !== (stack === 'flutter' ? 18 : 23) || files.length !== expected.size ||
        files.some(file => !file.isFile() || !expected.has('contracts/requirements/' + file.name))) {
      throw new Error('Incomplete R10+ catalog set: ' + stack);
    }
    result.set(stack, expected);
  }
  return result;
}
