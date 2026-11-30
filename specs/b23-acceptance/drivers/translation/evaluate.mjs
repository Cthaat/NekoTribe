import { createHash, createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { languageCase, cacheCase, promptFor } from './plan.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const natural = n => Number.isSafeInteger(n) && n >= 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ownKeys = (value, keys) => record(value) && isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
const nonempty = value => typeof value === 'string' && value.length > 0;

// An observed contradiction stays a FAIL even if another independent receipt is missing.
function all(values) {
  if (values.includes(false)) return false;
  return values.length && values.every(value => value === true) ? true : undefined;
}

function across(steps, rows, check) {
  return all(steps.map(step => rows.has(step.name) ? check(rows.get(step.name), step) : undefined));
}

function numbers(value) {
  return typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
}

function httpMatches(result, step) {
  if (step.status === null) return result.cancelled === true;
  const { status, json, headers } = result;
  if (status !== step.status || headers['cache-control'] !== 'private, no-store') return false;
  if (status === 200) {
    const hasBucket = ['ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset'].every(key => numbers(headers[key]));
    return hasBucket && ownKeys(json, ['code', 'message', 'data', 'meta']) && json.code === 200 &&
      nonempty(json.message) && json.meta === null && ownKeys(json.data, ['text', 'target_language']) &&
      json.data.target_language === step.target && json.data.text === step.wireText;
  }
  return json?.error === true && json.url === '/api/v2/ai/translate' && json.statusCode === status &&
    json.data?.code === 100 * status + 1 && json.data.data === null && json.data.meta === null &&
    nonempty(json.statusMessage) && nonempty(json.message) && nonempty(json.data.message);
}

function modelMatches(row, step, template, golden) {
  if (!Array.isArray(row.calls) || !natural(row.egressCount)) return undefined;
  if (row.calls.length !== step.calls || row.egressCount !== step.calls) return false;
  return all(row.calls.length ? row.calls.map(call => {
    if (!record(call) || !Object.hasOwn(call, 'messages') ||
        !Object.hasOwn(call, step.status === null ? 'cancelled' : 'replyText')) return undefined;
    return isDeepStrictEqual(call.messages, promptFor(step, template, golden)) &&
      (step.status === null ? call.cancelled === true : call.replyText === step.modelText);
  }) : [true]);
}

function keyRead(value) {
  return value === null || (record(value) && hash(value.keySha256) && typeof value.hit === 'boolean');
}

function redisObservation(row) {
  return natural(row.reservationCost) && natural(row.reservationAttempts) && natural(row.admissionAttempts) &&
    natural(row.cacheReadAttempts) &&
    keyRead(row.read) && Array.isArray(row.writes) && row.writes.every(item =>
      hash(item.keySha256) && typeof item.applied === 'boolean');
}

function languageRedis(row, step) {
  if (!redisObservation(row)) return undefined;
  if (step.status === 400) return row.cacheReadAttempts === 0 && row.read === null &&
    row.writes.length === 0 && row.reservationAttempts === 0;
  if (row.cacheReadAttempts !== 1 || !row.read || row.read.hit || row.reservationCost !== 1 || row.reservationAttempts !== 1) return false;
  if (step.status !== 200) return row.writes.length === 0;
  return row.writes.length === 1 && row.writes[0].applied && row.writes[0].keySha256 === row.read.keySha256;
}

function cacheRedis(rows, steps) {
  const basic = across(steps, rows, (row, step) => {
    if (!redisObservation(row)) return undefined;
    if (row.admissionAttempts !== 1 || row.reservationCost !== step.reserve ||
        row.reservationAttempts !== step.reserve) return false;
    if (step.name.startsWith('generation-03-')) return row.cacheReadAttempts === 0 && row.read === null && row.writes.length === 0;
    if (row.cacheReadAttempts !== 1 || !row.read) return false;
    if (['producer-warm', 'consumer-warm', 'ttl-warm', 'hit-small-context', 'cache-utf8-valid'].includes(step.name)) {
      return row.read.hit && row.writes.length === 0;
    }
    if (['cache-utf8-miss', 'cache-link-miss'].includes(step.name)) return row.read.hit;
    if (step.name === 'cancel-provider' || step.name === 'miss-small-context') return !row.read.hit && row.writes.length === 0;
    return !row.read.hit && row.writes.some(item =>
      item.applied && item.mode === 'NX' && item.ttlMs === 120000 && item.keySha256 === row.read.keySha256);
  });
  const cold = rows.get('producer-cold');
  const warm = ['producer-warm', 'consumer-warm', 'ttl-warm'].map(name => rows.get(name));
  const other = ['other-actor', 'other-language', 'other-provider-revision', 'rebuilt-binding-same-revision'].map(name => rows.get(name));
  const expired = rows.get('after-real-expiry');
  let identity;
  if ([cold, ...warm, ...other, expired].every(row => row && redisObservation(row))) {
    const key = cold.read?.keySha256;
    const distinct = other.map(row => row.read?.keySha256);
    const ttl = cold.writes[0]?.expiryMs;
    if (hash(key) && natural(ttl) && warm.every(row => natural(row.read?.expiryMs))) {
      identity = warm.every(row => row.read?.keySha256 === key && row.read.expiryMs === ttl) &&
        distinct.every(value => hash(value) && value !== key) && new Set(distinct).size === distinct.length &&
        expired.read?.keySha256 === key && expired.read.hit === false && natural(expired.read.observedAtMs) &&
        expired.read.observedAtMs >= ttl;
    }
  }
  return all([basic, identity]);
}

function rawBytes(rows, steps) {
  const pair = steps.filter(step => step.name === 'cache-utf8-miss' || step.name === 'cache-utf8-valid');
  return across(pair, rows, (row, step) => {
    if (!redisObservation(row) || !hash(row.read?.valueSha256)) return undefined;
    return row.cacheReadAttempts === 1 && row.read.hit && row.read.valueSha256 === sha(Buffer.from(step.cacheHex, 'hex')) &&
      row.reservationCost === step.reserve && row.reservationAttempts === step.reserve &&
      (step.reserve > 0 || row.writes.length === 0);
  });
}

function outages(rows, steps) {
  return across(steps, rows, (row, step) => {
    if (!redisObservation(row) || !Array.isArray(row.faults) || !nonempty(row.admissionAck) ||
        !nonempty(row.reservationAck)) return undefined;
    if (row.admissionAttempts !== 1) return false;
    if (step.name === 'healthy-warm-seed') {
      return !row.faults.length && row.reservationCost === 1 && row.writes.some(item => item.applied);
    }
    if (step.name === 'cache-down') {
      return isDeepStrictEqual(row.faults, ['cache']) && row.cacheReadAttempts === 1 && row.admissionAck === 'accepted' &&
        row.reservationAck === 'accepted' && row.reservationCost === 1 && row.reservationAttempts === 1;
    }
    if (step.name === 'quota-ack-lost') {
      return isDeepStrictEqual(row.faults, ['quota-channel']) && row.admissionAck === 'accepted' &&
        row.reservationAck === 'lost-after-execution' && row.reservationAttempts === 1 && row.reservationCost === 1 &&
        row.writes.length === 0;
    }
    return isDeepStrictEqual(row.faults, ['admission']) && row.admissionAck === 'unavailable' &&
      row.reservationAttempts === 0 && row.reservationCost === 0 && row.cacheReadAttempts === 0 &&
      row.read === null && row.writes.length === 0;
  });
}

function goldenFrames(rows, golden, target) {
  const expected = golden.vectors.map(vector => {
    const frame = Buffer.concat(vector.values.flatMap(value => {
      const bytes = Buffer.from(value, 'utf8');
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      return [length, bytes];
    }));
    const digest = createHmac('sha256', Buffer.from(golden.fixture_key_hex, 'hex')).update(frame).digest('hex');
    if (frame.toString('hex') !== vector.frame_hex || digest !== vector.hmac_sha256) throw new Error('Authority mismatch');
    return { id: vector.id, frameHex: vector.frame_hex, key: golden.key_prefix + digest };
  });
  return all(target.split('->').map(stack => {
    const row = rows.get(stack);
    if (!Array.isArray(row?.golden) || typeof row.acceptsGeneration03 !== 'boolean') return undefined;
    return isDeepStrictEqual(row.golden, expected) && row.acceptsGeneration03 === false;
  }));
}

function linkArtifacts(rows, request, vectors, linkRule) {
  const actual = rows.get(request.target)?.links;
  if (!Array.isArray(actual)) return undefined;
  const expected = vectors.cases.map(vector => {
    const accept = linkRule(vector.input, vector.output);
    if (accept !== vector.accept) throw new Error('Authority mismatch');
    return { id: vector.id, accept };
  });
  return isDeepStrictEqual(actual, expected);
}

function generation(rows) {
  const names = ['producer-cold', 'consumer-warm', 'other-provider-revision', 'rebuilt-binding-same-revision',
    'generation-03-first', 'generation-03-again'];
  const items = names.map(name => rows.get(name));
  if (!items.every(row => row && hash(row.shareSecretSha256) && nonempty(row.redisIdentity) && nonempty(row.deployment) &&
      nonempty(row.binding) && natural(row.revision) && typeof row.keyGeneration === 'string')) return undefined;
  const [producer, consumer, revised, rebuilt, invalid, invalidAgain] = items;
  const same = ['shareSecretSha256', 'redisIdentity', 'deployment', 'binding', 'revision', 'keyGeneration'];
  return same.every(field => producer[field] === consumer[field]) && producer.revision !== revised.revision &&
    rebuilt.revision === consumer.revision && rebuilt.binding !== consumer.binding &&
    invalid.keyGeneration === '03' && invalidAgain.keyGeneration === '03';
}

function fences(rows) {
  const check = (name, field, verify) => rows.has(name) && rows.get(name)[field] !== undefined
    ? verify(rows.get(name)[field]) : undefined;
  return all([
    check('after-real-expiry', 'naturalExpiry', item => item?.mutationCount === 0 &&
      natural(item?.redisNowMs) && natural(item?.expiryMs) && item.redisNowMs >= item.expiryMs),
    check('cancel-provider', 'cancellation', item => natural(item?.modelAcceptedAtMs) &&
      natural(item?.socketClosedAtMs) && natural(item?.releaseAtMs) &&
      item.modelAcceptedAtMs <= item.socketClosedAtMs && item.socketClosedAtMs <= item.releaseAtMs),
    ...['hit-small-context', 'miss-small-context'].map(name => check(name, 'contextBudget', item =>
      natural(item?.inputBytes) && natural(item?.availableBytes) && item.inputBytes > item.availableBytes))
  ]);
}

function audit(rows, steps) {
  const requestTexts = steps.map(step => step.body.text);
  return across(steps, rows, row => {
    if (!Array.isArray(row.lines) || !row.lines.length || !row.lines.every(line => typeof line === 'string')) return undefined;
    // The private collector requires complete service log coverage for each request.
    return row.lines.every(line => !requestTexts.some(text => line.includes(text)) &&
      !/neko:ai:translate:v1:[0-9a-f]{64}/i.test(line));
  });
}

export function evaluate(request, steps, observations, fixtures) {
  const empty = new Map();
  const data = source => observations[source]?.rows ?? empty;
  const http = () => across(steps, data('http'), httpMatches);
  const model = () => across(steps, data('model'), (row, step) => modelMatches(row, step, fixtures.template, fixtures.golden));
  if (request.case === languageCase) return {
    http: { validationLanguageOutputAndAddedLinkErrors: http() },
    model: { onlyOriginalExplicitTextAndExpectedOutput: model() },
    redis: { invalidInputAndOutputNeverWarmCache: across(steps, data('redis'), languageRedis) },
    artifact: { productionAndReferenceAgreeOnLiteralLinks: linkArtifacts(data('artifact'), request, fixtures.vectors, fixtures.linkRule) }
  };
  if (request.case === cacheCase) return {
    http: { authorizedPairSharesResultOtherIdentitiesMiss: http() },
    redis: { sameCacheKeyIsolatedIdentitiesTtlNoSlidingAndHitZeroInference: cacheRedis(data('redis'), steps),
      malformedUtf8MissDiffersFromLiteralReplacementCharacter: rawBytes(data('redis'), steps) },
    artifact: { productionCacheFrameMatchesTwoGoldenHmacs: goldenFrames(data('artifact'), fixtures.golden, request.target) },
    model: { producerAndRealMissUseExactV1Template: model() },
    deployment: { nonReusedBindingGenerationSameRevisionAndSharedRedisIdentity: generation(data('deployment')) },
    control: { clockExpiryCancellationAndContextBudgetFences: fences(data('control')) }
  };
  return {
    http: { cacheOutageFallsBackButQuotaAndAdmissionFailClosed: http() },
    redis: { independentCacheQuotaAdmissionFaults: outages(data('redis'), steps) },
    model: { noCallWithoutProvedReservationAndAdmission: model() },
    audit: { noTextOrRawCacheKey: audit(data('audit'), steps) }
  };
}
