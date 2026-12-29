import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { createError } from 'h3';
import * as sms from '../server/utils/sms-provider.ts';
import * as limits from '../server/utils/otp-send-limit.ts';

const phone = '13812345678';
const destination = '+86' + phone;
const code = '777777';
const config = {
  NEKO_SMS_ALIYUN_ACCESS_KEY_ID: 'fixture-id', NEKO_SMS_ALIYUN_ACCESS_KEY_SECRET: 'fixture-secret',
  NEKO_SMS_ALIYUN_SIGN_NAME: '测试', NEKO_SMS_ALIYUN_TEMPLATE_CODE: 'SMS_TEST',
  NEKO_SMS_TENCENT_SECRET_ID: 'fixture-id', NEKO_SMS_TENCENT_SECRET_KEY: 'fixture-secret',
  NEKO_SMS_TENCENT_SIGN_NAME: '测试', NEKO_SMS_TENCENT_TEMPLATE_ID: '123',
  NEKO_SMS_TENCENT_SDK_APP_ID: '456',
  NEKO_SMS_TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), NEKO_SMS_TWILIO_AUTH_TOKEN: 'fixture-secret',
  NEKO_SMS_TWILIO_FROM: '+12025550111'
};
const compiled = ts.transpileModule(readFileSync(new URL('../server/services/v2/auth.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

function fixture(env, transport = async () => { throw Error('Network disabled'); }) {
  const logs = [], writes = [], commands = [];
  const fail = (statusCode, message) => { throw createError({ statusCode, message, data: { code: statusCode * 100 + 1 } }); };
  const deps = {
    h3: { createError, setResponseHeader: (event, key, value) => { event.headers[key] = String(value); } },
    crypto: { default: { randomInt: () => 7, randomUUID: () => 'fixture' } },
    bcrypt: { default: { hash: async value => createHash('sha256').update(value).digest('hex') } },
    '~/server/utils/otp-send-limit': limits,
    '~/server/utils/sms-provider': { ...sms, createSmsProvider: () => sms.createSmsProvider(env, transport) },
    '~/server/utils/logging': { logWarn: (...fields) => logs.push(fields) },
    '../../utils/auth-entry-errors': { v2ServiceUnavailable: () => fail(503, 'Unavailable') },
    '~/server/utils/v2': {
      v2Body: event => event.body, v2String: (value, fallback) => value ?? fallback,
      v2RequiredString: (body, key) => body[key], v2Number: Number,
      v2Throw: fail, v2BadRequest: message => fail(400, message),
      v2One: async () => ({ ID: 42 }), v2Execute: async (_, sql, binds) => writes.push({ sql, binds }),
      v2Ok: data => ({ code: 200, data })
    }
  };
  const api = {};
  vm.runInNewContext(compiled, { exports: api, require: name => deps[name] ?? {} });
  const event = {
    body: { type: 'register', channel: 'sms', account: phone }, headers: {},
    context: { redis: { async eval(...args) {
      commands.push(args);
      return args[1] === 2 ? 0 : [1, 9, 86400000];
    } } }
  };
  return { logs, writes, commands, event, send: () => api.v2CreateOtp(event, {}) };
}

test('default and disabled preserve 50101 before validation or storage, unknown and incomplete providers fail closed', async () => {
  for (const name of [undefined, '', 'disabled', 'unknown', 'aliyun', 'tencent', 'twilio']) {
    const f = fixture({ NEKO_SMS_PROVIDER: name });
    f.event.body.account = 'not-a-number';
    const disabled = !name || name === 'disabled';
    await assert.rejects(f.send(), error => {
      if (disabled) assert.equal(error.message, '短信验证码暂不可用');
      return error.data.code === (disabled ? 50101 : 50301);
    });
    assert.deepEqual([f.commands.length, f.writes.length], [0, 0]);
  }
});

test('mock persists only a hash, shares Go cooldown and daily keys across domestic aliases', async () => {
  const f = fixture({ NEKO_SMS_PROVIDER: 'mock' });
  const reply = await f.send();
  assert.equal(reply.data.verification_id, 'otp_fixture');
  assert.equal(reply.data.account, phone);
  assert.equal(f.writes[0].binds.send_channel, 'sms');
  assert.equal(f.writes[0].binds.verification_code_hash, createHash('sha256').update(code).digest('hex'));
  assert.deepEqual(f.commands[0].slice(2), limits.otpSendKeys(destination));
  assert.deepEqual(f.commands[1].slice(2), [
    'neko:auth:sms-day:v1:' + createHash('sha256').update(destination).digest('hex'), 10, 86400000
  ]);
  f.event.body.account = destination;
  await f.send();
  assert.deepEqual(f.commands.slice(0, 2), f.commands.slice(2));
  assert.ok(!JSON.stringify(f.commands).includes(phone));
  assert.deepEqual(f.logs, []);
  assert.equal(sms.maskPhone(phone), '138****5678');
  assert.equal(sms.maskPhone(destination), '138****5678');
  assert.equal(sms.maskPhone('+12025550123'), '****0123');
  assert.equal(sms.maskPhone('bad'), '****');
  for (const invalid of ['+8611111111111', 'user@example.com', '13812345678,13812345678']) {
    f.event.body.account = invalid;
    await assert.rejects(f.send(), { statusCode: 400 });
  }
  assert.equal(f.writes.length, 2);
});

test('cooldown, daily capacity and unavailable quota stop before OTP persistence', async () => {
  for (const [cooldown, daily, expected] of [[42, null, 42], [0, [0, 0, 5001], 6], [0, [1, 9, -1], null]]) {
    const f = fixture({ NEKO_SMS_PROVIDER: 'mock' });
    let calls = 0;
    f.event.context.redis.eval = async () => ++calls === 1 ? cooldown : daily;
    await assert.rejects(f.send(), { statusCode: expected ? 429 : 503 });
    assert.equal(f.event.headers['Retry-After'], expected ? String(expected) : undefined);
    assert.equal(calls, cooldown ? 1 : 2);
    assert.equal(f.writes.length, 0);
  }
});

for (const [name, receipt, throttle] of [
  ['aliyun', { Code: 'OK' }, { Code: 'isv.BUSINESS_LIMIT_CONTROL' }],
  ['tencent', { Response: { SendStatusSet: [{ Code: 'Ok' }] } }, { Response: { Error: { Code: 'RequestLimitExceeded' } } }],
  ['twilio', { sid: 'SMtest', status: 'queued' }, null]
]) {
  test(name + ' constructs a signed POST and redacts all provider failures', async () => {
    let request;
    const env = { ...config, NEKO_SMS_PROVIDER: name };
    const provider = sms.createSmsProvider(env, async (url, options) => {
      request = { url, ...options };
      return Response.json(receipt);
    });
    await provider.send(destination, code);
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.ok(!request.url.includes(code) && !request.url.includes(phone));
    assert.ok(!JSON.stringify(provider).includes('fixture-secret'));
    const params = new URLSearchParams(request.body);
    if (name === 'aliyun') {
      assert.equal(request.url, 'https://dysmsapi.aliyuncs.com/');
      assert.equal(params.get('PhoneNumbers'), destination.slice(1));
      assert.deepEqual(JSON.parse(params.get('TemplateParam')), { code });
      assert.equal(request.headers['x-acs-content-sha256'], createHash('sha256').update(request.body).digest('hex'));
      assert.match(request.headers.authorization, /^ACS3-HMAC-SHA256 .*Signature=[a-f0-9]{64}$/);
    } else if (name === 'tencent') {
      assert.equal(request.url, 'https://sms.tencentcloudapi.com/');
      assert.deepEqual(JSON.parse(request.body).PhoneNumberSet, [destination]);
      assert.deepEqual(JSON.parse(request.body).TemplateParamSet, [code]);
      assert.match(request.headers.authorization, /^TC3-HMAC-SHA256 .*Signature=[a-f0-9]{64}$/);
    } else {
      assert.equal(new URL(request.url).host, 'api.twilio.com');
      assert.equal(params.get('To'), destination);
      assert.ok(params.get('Body').includes(code));
      assert.equal(params.get('From'), config.NEKO_SMS_TWILIO_FROM);
      assert.match(request.headers.authorization, /^Basic /);
    }
    const secret = [phone, code, 'fixture-secret'].join(' ');
    for (const [transport, status] of [
      [async () => { throw new Error(secret); }, 503],
      [async () => Response.json({ message: secret }), 503],
      [async () => new Response(secret, { status: 429 }), 429],
      [async () => throttle ? Response.json(throttle) : Response.json({ status: 'failed', sid: secret }), throttle ? 429 : 503]
    ]) {
      const f = fixture(env, transport);
      await assert.rejects(f.send(), error => {
        const diagnostic = JSON.stringify([error, error.stack, error.cause, f.logs]);
        for (const sensitive of secret.split(' ')) assert.ok(!diagnostic.includes(sensitive));
        assert.equal(f.logs[0][1].phone, '138****5678');
        return error.statusCode === status;
      });
      if (status === 429) assert.equal(f.event.headers['Retry-After'], '60');
    }
  });
}
