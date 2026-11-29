import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const HEAD = '2b48776108163c62decd0a4aedc4b1871011e65a';
const AUTHORITY = '4968b38d58bf231b8fe93e31eb4c2f7385b97d87';
const VECTOR_PATH = 'specifications/scenarios/media-multipart.json';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function git(tree, ...args) {
  return execFileSync('git', ['-C', tree, ...args], { maxBuffer: 2 * 1024 * 1024 });
}

function pinnedCheckout(path, head) {
  const tree = resolve(path);
  assert.equal(git(tree, 'rev-parse', 'HEAD').toString().trim(), head, 'pinned checkout');
  assert.equal(git(tree, 'status', '--porcelain=v1', '--untracked-files=normal').toString().trim(), '',
    'clean checkout required');
  return tree;
}

async function loadCandidate(candidate) {
  const signer = 'server/storage/providers/s3-request.ts';
  const signerPath = resolve(candidate, signer);
  const require = createRequire(join(candidate, 'package.json'));
  const { build } = require('esbuild');
  let seamCount = 0;
  const output = await build({
    stdin: {
      contents: [
        "export { presignPart, takeCanonicalDigest } from './server/storage/providers/s3-request';",
        "export { uploadKeys, signedPlan, storeBinding } from './server/storage/multipart-s3';",
        "export { ownedPreviewKeys } from './server/storage/variant-keys';",
      ].join('\n'),
      resolveDir: candidate,
      sourcefile: 'b13-public-vector-export.ts',
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    plugins: [{
      name: 'observe-candidate-canonical-hash',
      setup(builder) {
        builder.onLoad({ filter: /s3-request\.ts$/ }, async ({ path }) => {
          if (resolve(path) !== signerPath) return undefined;
          const source = await readFile(path, 'utf8');
          assert.equal(source.replace(/\r\n/g, '\n'), git(candidate, 'show', HEAD + ':' + signer).toString());
          // Observe the digest already used by the candidate HMAC. No signing expression changes.
          const seam = "const hash = createHash('sha256').update(canonical).digest('hex');";
          assert.equal(source.split(seam).length, 2, 'one exact candidate digest observation point');
          seamCount++;
          return {
            contents: "let observedCanonicalDigest: string | undefined;\n" +
              source.replace(seam, seam + "\n  observedCanonicalDigest = hash;") +
              "\nexport function takeCanonicalDigest() {\n" +
              "  const value = observedCanonicalDigest;\n  observedCanonicalDigest = undefined;\n  return value;\n}\n",
            loader: 'ts',
            resolveDir: join(candidate, 'server/storage/providers'),
          };
        });
      },
    }],
  });
  assert.equal(seamCount, 1, 'candidate signer instrumented');
  const module = { exports: {} };
  new Function('module', 'exports', 'require', output.outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}

function signingExport(candidate, fixture) {
  const { host, bucket, region, sessionToken, key, uploadId, utc, expiresSeconds, partNumber, contentLength } = fixture;
  const config = { endpoint: new URL('https://' + host), bucket, region,
    accessKey: 'fixture', secretKey: 'fixture', sessionToken };
  const rows = [
    ['baseline', partNumber, contentLength],
    ['changedLength', partNumber, contentLength + 1],
    ['changedPart', partNumber + 1, contentLength],
  ];
  const output = {};
  for (const [label, part, length] of rows) {
    output[label] = candidate.presignPart(config, key, uploadId, part, length, utc, expiresSeconds);
    const digest = candidate.takeCanonicalDigest();
    assert.match(digest, /^[0-9a-f]{64}$/, 'one digest captured from the actual candidate signer');
    output[label + 'CanonicalSha256'] = digest;
  }
  return output;
}

function syntheticProvider(config, fn) {
  const env = {
    STORAGE_TYPE: 's3',
    STORAGE_S3_STORE_ID: config.store,
    STORAGE_S3_ENDPOINT: config.endpoint,
    STORAGE_S3_BUCKET: 'fixtures',
    STORAGE_S3_REGION: 'us-east-1',
    STORAGE_S3_ACCESS_KEY: 'fixture',
    STORAGE_S3_SECRET_KEY: 'fixture',
    STORAGE_S3_SESSION_TOKEN: '',
    STORAGE_S3_CREDENTIAL_EXPIRES_AT: '',
  };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, env);
    return fn();
  } finally {
    for (const [key, old] of previous) {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  }
}

function objectKeys(candidate, fixture) {
  const persisted = { ...fixture, fileName:'original.png', leaseEpoch:1,
    clock:'2026-01-02T03:04:05Z', endpoint:'https://objects.example.invalid:9443' };
  // The key boundary intentionally receives persisted identifiers only; display name
  // and the completion lease travel with the row and do not enter key derivation.
  const axes = {
    baseline: {},
    month: {clock:'2026-02-02T03:04:05Z'},
    filename: {fileName:'renamed.jpg'},
    leaseEpoch: {leaseEpoch:4},
    endpointAlias: {endpoint:'https://objects-alias.example.invalid:9443'},
  };
  const output = {};
  for (const [axis, change] of Object.entries(axes)) {
    const row = { ...persisted, ...change };
    output[axis] = syntheticProvider({store:row.store_id, endpoint:row.endpoint}, () => {
      assert.equal(candidate.storeBinding(row.store_id), row.store_id, 'stable logical namespace');
      const keys = Object.fromEntries(['public', 'chat', 'post'].map(scope =>
        [scope, candidate.uploadKeys(row.owner_id, row.media_id, row.upload_id, scope)]));
      const plan = candidate.signedPlan(keys.public.staging, 1, 'fixture-provider-id', Date.parse(row.clock));
      const url = new URL(plan.parts[0].url);
      assert.equal(url.origin, new URL(row.endpoint).origin, 'candidate signer uses the supplied equivalent endpoint');
      assert.equal(url.searchParams.get('X-Amz-Date'), row.clock.replace(/[:-]/g, ''), 'supplied time reaches candidate signer');
      const [, bucket, ...staging] = url.pathname.split('/');
      assert.equal(bucket, 'fixtures');
      assert.equal(staging.join('/'), keys.public.staging, 'candidate signed PUT uses the returned staging key');
      assert.equal(keys.chat.staging, keys.public.staging);
      assert.equal(keys.post.staging, keys.public.staging);
      const preview = candidate.ownedPreviewKeys(keys.public.original);
      const privateDerivatives = [keys.chat, keys.post].flatMap(item =>
        Object.values(candidate.ownedPreviewKeys(item.original) ?? {}));
      return {
        staging_key:keys.public.staging, public_original:keys.public.original,
        public_thumb:preview.thumb, public_medium:preview.medium,
        chat_original:keys.chat.original, post_original:keys.post.original,
        private_derivatives:privateDerivatives,
      };
    });
  }
  return output;
}

const { values } = parseArgs({ options:{candidate:{type:'string'}, authority:{type:'string'}} });
assert(values.candidate && values.authority, 'usage: node export_nuxt_multipart.mjs --candidate <Nuxt tree> --authority <authority tree>');
const candidate = pinnedCheckout(values.candidate, HEAD);
const authority = pinnedCheckout(values.authority, AUTHORITY);
const bytes = git(authority, 'show', AUTHORITY + ':' + VECTOR_PATH);
assert.equal(sha256(bytes), 'e29cff974023f9d9e34456fb32598419c285a2e72b2462a96a063319f0a5d404');
const spec = JSON.parse(bytes);
const vector = spec.cases.find(item => item.id === 'cross-stack-object-keys');
const runtime = await loadCandidate(candidate);
function record(caseId, output, fixture) {
  const material = { head:HEAD, authority:AUTHORITY, ...(fixture ? {fixture} : {}), output };
  return { ...material, observationReceipt:'nuxt-public-vector/' + caseId + '/' + sha256(JSON.stringify(material)) };
}
const reports = {
  sigv4: record('sigv4', signingExport(runtime, spec.signingFixture)),
  'cross-stack-object-keys': record('cross-stack-object-keys', objectKeys(runtime, vector.given), vector.given),
};
process.stdout.write(JSON.stringify(reports) + '\n');
