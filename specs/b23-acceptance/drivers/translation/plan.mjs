export const languageCase = 'translate-language-and-bytes';
export const cacheCase = 'translate-actor-model-and-ttl';
export const outageCase = 'translate-cache-unavailable';
export const stacks = new Set(['nuxt', 'go', 'rust']);
export const cases = new Set([languageCase, cacheCase, outageCase]);

export function makePlan(input, vectors, golden) {
  const [first, second] = input.target.split('->');
  const steps = [];
  const add = (name, body, modelText, status = 200, options = {}) => {
    const { stack = first, actor = 'a', action = 'cold', wireText = modelText,
      target = 'fr', reserve = status === 400 ? 0 : 1, calls = reserve, ...requirements } = options;
    steps.push({ name, stack, actor, body, modelText, status, action, wireText, target, reserve, calls, ...requirements });
  };
  const body = (text, target_language = 'fr') => ({ text, target_language });
  const example = golden.vectors[0].values[4];
  if (input.case === languageCase) {
    const exact = '猫'.repeat(2730) + 'ab';
    add('normalize-auto', body(example, 'zh-hANS'), '固定答复', 200, { target: 'zh-Hans' });
    add('exact-8192', { ...body(exact), source_language: 'EN' }, 'Fixture exact response');
    for (const [name, payload] of [
      ['over-8192', body(exact + 'x')], ['unknown-target', body('Public fixture', 'uk')],
      ['explicit-auto', { ...body(example), source_language: 'auto' }],
      ['whitespace', body(' \u00a0\n')], ['unpaired-surrogate', body('\ud800')]
    ]) add(name, payload, 'Unexpected invalid-input model call', 400);
    add('empty-output', body('Public empty-output fixture'), '', 503);
    add('blank-output', body('Public whitespace-output fixture'), ' \t\n', 503);
    for (const vector of vectors.cases) {
      add('link-' + vector.id, body(vector.input), vector.output, vector.accept ? 200 : 503,
        { vector: vector.id, action: 'cold' });
    }
  } else if (input.case === cacheCase) {
    const base = body(example, 'zh-Hans');
    const baseResult = 'Fixture producer result';
    add('producer-cold', base, baseResult, 200, { target: 'zh-Hans', action: 'reset-chain' });
    add('producer-warm', base, 'Fixture unexpected warm model', 200,
      { target: 'zh-Hans', action: 'observe-warm', wireText: baseResult, calls: 0, reserve: 0 });
    add('consumer-warm', base, 'Fixture unexpected cross-stack model', 200,
      { stack: second, target: 'zh-Hans', action: 'observe-warm', wireText: baseResult, calls: 0, reserve: 0 });
    add('other-actor', base, 'Fixture other actor result', 200, { stack: second, actor: 'b', target: 'zh-Hans' });
    add('other-language', body(example, 'de'), 'Fixture other language result', 200, { stack: second, target: 'de' });
    add('other-provider-revision', base, 'Fixture other revision result', 200,
      { stack: second, target: 'zh-Hans', action: 'other-provider-revision' });
    add('rebuilt-binding-same-revision', base, 'Fixture rebuilt binding result', 200,
      { stack: second, target: 'zh-Hans', action: 'rebuild-provider-same-revision' });
    add('ttl-warm', base, 'Fixture unexpected sliding hit', 200,
      { stack: second, target: 'zh-Hans', action: 'restore-base-before-expiry', wireText: baseResult, calls: 0, reserve: 0 });
    add('after-real-expiry', base, 'Fixture renewed result', 200,
      { stack: second, target: 'zh-Hans', action: 'wait-natural-expiry' });
    add('cache-link-miss', body('Public bad-cache-link fixture'), 'Fixture recovered link-free result', 200,
      { stack: second, action: 'seed-invalid-link', cacheValue: 'https://introduced.example.invalid/a' });
    add('cache-utf8-miss', body('Public malformed-cache fixture'), 'Fixture recovered UTF-8 result', 200,
      { stack: second, action: 'seed-malformed-utf8',
        cacheHex: '7b2276657273696f6e223a312c2274657874223a2261ff62227d' });
    add('cache-utf8-valid', body('Public literal-replacement fixture'), 'Fixture unexpected literal replacement miss', 200,
      { stack: second, action: 'seed-literal-replacement', wireText: 'a\ufffdb', calls: 0, reserve: 0,
        cacheHex: '7b2276657273696f6e223a312c2274657874223a2261efbfbd62227d' });
    const cancelled = body('Public cancellation fixture');
    add('cancel-provider', cancelled, 'Fixture cancelled result', null, { stack: first, action: 'hold-model-response' });
    add('after-cancel', cancelled, 'Fixture post-cancel miss', 200, { stack: second, action: 'after-cancel' });
    add('hit-small-context', base, 'Fixture unexpected budget check', 200,
      { stack: second, target: 'zh-Hans', action: 'same-key-context-budget', wireText: 'Fixture renewed result', calls: 0, reserve: 0 });
    add('miss-small-context', body('Public budget overflow fixture'), 'Fixture unexpected oversize inference', 503,
      { stack: second, action: 'same-budget-cold-key', calls: 0, reserve: 0 });
    const gen = body('Public noncanonical-generation fixture');
    add('generation-03-first', gen, 'Fixture first uncached result', 200, { stack: second, action: 'generation-03' });
    add('generation-03-again', gen, 'Fixture second uncached result', 200, { stack: second, action: 'generation-03' });
  } else {
    const warm = body('Public admission failure fixture');
    add('healthy-warm-seed', warm, 'Fixture warmed before admission outage', 200, { action: 'reset-chain' });
    add('cache-down', body('Public independent cache outage fixture'), 'Fixture healthy quota response', 200,
      { action: 'fault-cache-only' });
    add('quota-ack-lost', body('Public lost reservation reply fixture'), 'Fixture unexpected model call', 503,
      { action: 'fault-quota-reply-only', calls: 0 });
    add('admission-down-warm', warm, 'Fixture unexpected model on admission outage', 503,
      { action: 'fault-admission-only', calls: 0, reserve: 0 });
  }
  return steps;
}

export function promptFor(step, template, golden) {
  const canonical = value => golden.language_tags.find(tag => tag.toLowerCase() === value.toLowerCase());
  const source = step.body.source_language ? canonical(step.body.source_language) : template.source_when_omitted;
  const system = template.system.replace('{{source_language}}', source).replace('{{target_language}}', step.target);
  return [{ role: 'system', content: system }, { role: 'user', content: step.body.text }];
}
