import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const built = await build({
  stdin: { contents:"export {isChannelDigestText} from './server/services/ai/channel-digest-output.ts'",
    resolveDir:root, loader:'ts' }, bundle:true, platform:'node', format:'esm', write:false,
});
const { isChannelDigestText } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);

test('channel digests accept ordinary prose but reject links, contacts, identifiers and citations', () => {
  for (const value of ['The release was postponed to 2026-11-30.', '发布改到2026-11-30，剩余三个问题。']) {
    assert.equal(isChannelDigestText(value), true, value);
  }
  for (const value of [
    '　', '\u200B\u200D\uFEFF', ' \u200B ', 'See ftp://example.com/file', 'Follow //example.com/path', 'Write to contact@example.com',
    'Phone (202) 555-0101', '联系电话１３８００１３８０００', 'Ask ＠release-team', 'user_id: 93',
    'See [1]', 'See [source 3]', '查看【消息 12】', 'See [details](#source)', '{"sources":[{"id":12}]}'
  ]) {
    assert.equal(isChannelDigestText(value), false, value);
  }
});
