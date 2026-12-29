import { createHash, createHmac, randomUUID } from 'node:crypto';
import type Redis from 'ioredis';

export interface SmsProvider {
  readonly name: 'mock' | 'aliyun' | 'tencent' | 'twilio';
  send(phone: string, code: string): Promise<void>;
}

type Environment = Readonly<Record<string, string | undefined>>;
type Transport = (url: string, options: RequestInit) => Promise<Response>;

export function smsPhone(account: string): string | null {
  if (/^1[3-9]\d{9}$/.test(account)) return '+86' + account;
  if (account.startsWith('+86') && !/^1[3-9]\d{9}$/.test(account.slice(3))) return null;
  return /^\+[1-9]\d{7,14}$/.test(account) ? account : null;
}

export function maskPhone(phone: string): string {
  const number = smsPhone(phone);
  if (!number) return '****';
  return number.startsWith('+86')
    ? number.slice(3, 6) + '****' + number.slice(-4)
    : '****' + number.slice(-4);
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest();
const form = 'application/x-www-form-urlencoded';

function required(env: Environment, name: string): string {
  const value = env['NEKO_SMS_' + name]?.trim();
  if (!value || /[\r\n]/.test(value)) throw new Error('SMS configuration unavailable');
  return value;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

export class SmsThrottled extends Error {
  constructor() { super('SMS delivery throttled'); }
}

type SendRequest = (phone: string, code: string) => Promise<boolean>;

// Only return a fixed failure. Vendor bodies and transport errors can echo the
// destination, credentials and code. Never attach them as an error cause.
function provider(name: SmsProvider['name'], request: SendRequest): SmsProvider {
  return {
    name,
    async send(phone, code) {
      const number = smsPhone(phone);
      if (number && /^\d{6}$/.test(code)) {
        try {
          if (await request(number, code)) return;
        } catch (error) {
          if (error instanceof SmsThrottled) throw new SmsThrottled();
        }
      }
      throw new Error('SMS delivery unavailable');
    }
  };
}

export function createSmsProvider(
  env: Environment = process.env,
  transport: Transport = globalThis.fetch
): SmsProvider | null {
  const name = env.NEKO_SMS_PROVIDER?.trim().toLowerCase();
  if (!name || name === 'disabled') return null;
  if (name === 'mock') return provider(name, async () => true);

  async function post(url: string, headers: Record<string, string>, body: string): Promise<Record<string, unknown>> {
    const response = await transport(url, {
      method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw new SmsThrottled();
      return {};
    }
    if (!response.body) return {};
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 65536) {
        await reader.cancel();
        return {};
      }
      chunks.push(value);
    }
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  }

  if (name === 'aliyun') {
    const id = required(env, 'ALIYUN_ACCESS_KEY_ID');
    const secret = required(env, 'ALIYUN_ACCESS_KEY_SECRET');
    const sign = required(env, 'ALIYUN_SIGN_NAME');
    const template = required(env, 'ALIYUN_TEMPLATE_CODE');
    return provider(name, async (phone, code) => {
      // RPC form parameters keep the OTP out of URLs and access logs.
      const body = new URLSearchParams({
        PhoneNumbers: phone.slice(1), SignName: sign,
        TemplateCode: template, TemplateParam: JSON.stringify({ code })
      }).toString();
      const headers: Record<string, string> = {
        'content-type': form, host: 'dysmsapi.aliyuncs.com',
        'x-acs-action': 'SendSms', 'x-acs-version': '2017-05-25',
        'x-acs-content-sha256': sha256(body),
        'x-acs-date': new Date().toISOString().slice(0, 19) + 'Z',
        'x-acs-signature-nonce': randomUUID()
      };
      const keys = Object.keys(headers).sort();
      const signed = keys.join(';');
      const canonical = keys.map(key => key + ':' + headers[key] + '\n').join('');
      const request = ['POST', '/', '', canonical, signed, sha256(body)].join('\n');
      const signature = hmac(secret, 'ACS3-HMAC-SHA256\n' + sha256(request)).toString('hex');
      headers.authorization = `ACS3-HMAC-SHA256 Credential=${id},SignedHeaders=${signed},Signature=${signature}`;
      const result = await post('https://dysmsapi.aliyuncs.com/', headers, body);
      if (result.Code === 'isv.BUSINESS_LIMIT_CONTROL' || result.Code === 'Throttling') throw new SmsThrottled();
      return result.Code === 'OK';
    });
  }

  if (name === 'tencent') {
    const id = required(env, 'TENCENT_SECRET_ID');
    const secret = required(env, 'TENCENT_SECRET_KEY');
    const app = required(env, 'TENCENT_SDK_APP_ID');
    const sign = required(env, 'TENCENT_SIGN_NAME');
    const template = required(env, 'TENCENT_TEMPLATE_ID');
    const region = env.NEKO_SMS_TENCENT_REGION?.trim() || 'ap-guangzhou';
    return provider(name, async (phone, code) => {
      const host = 'sms.tencentcloudapi.com';
      const body = JSON.stringify({
        PhoneNumberSet: [phone], SmsSdkAppId: app, SignName: sign,
        TemplateId: template, TemplateParamSet: [code]
      });
      const time = Math.floor(Date.now() / 1000);
      const day = new Date(time * 1000).toISOString().slice(0, 10);
      const scope = day + '/sms/tc3_request';
      const type = 'application/json; charset=utf-8';
      const canonical = `content-type:${type}\nhost:${host}\nx-tc-action:sendsms\n`;
      const signed = 'content-type;host;x-tc-action';
      const request = ['POST', '/', '', canonical, signed, sha256(body)].join('\n');
      const key = hmac(hmac(hmac('TC3' + secret, day), 'sms'), 'tc3_request');
      const signature = hmac(key, ['TC3-HMAC-SHA256', time, scope, sha256(request)].join('\n')).toString('hex');
      const result = await post('https://' + host + '/', {
        host, 'content-type': type, 'x-tc-action': 'SendSms', 'x-tc-timestamp': String(time),
        'x-tc-region': region, 'x-tc-version': '2021-01-11',
        authorization: `TC3-HMAC-SHA256 Credential=${id}/${scope}, SignedHeaders=${signed}, Signature=${signature}`
      }, body);
      const data = record(result.Response);
      const statuses = data.SendStatusSet;
      if (data.Error) {
        if (String(record(data.Error).Code).startsWith('RequestLimitExceeded')) throw new SmsThrottled();
        return false;
      }
      if (!Array.isArray(statuses) || statuses.length !== 1) return false;
      const status = record(statuses[0]).Code;
      if (status === 'LimitExceeded.PhoneNumberThirtySecondLimit' ||
          status === 'LimitExceeded.PhoneNumberOneHourLimit' ||
          status === 'LimitExceeded.PhoneNumberDailyLimit') throw new SmsThrottled();
      return status === 'Ok';
    });
  }

  if (name === 'twilio') {
    const sid = required(env, 'TWILIO_ACCOUNT_SID');
    if (!/^AC[0-9a-f]{32}$/i.test(sid)) throw new Error('SMS configuration unavailable');
    const token = required(env, 'TWILIO_AUTH_TOKEN');
    const from = required(env, 'TWILIO_FROM');
    return provider(name, async (phone, code) => {
      const body = new URLSearchParams({ To: phone, From: from, Body: `Your NekoTribe verification code is ${code}. It expires in 5 minutes.` });
      const result = await post(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        'content-type': form,
        authorization: 'Basic ' + Buffer.from(sid + ':' + token).toString('base64')
      }, body.toString());
      return typeof result.sid === 'string' && !!result.sid && !result.error_code &&
        ['accepted', 'queued', 'sending', 'sent', 'delivered'].includes(String(result.status));
    });
  }
  throw new Error('SMS configuration unavailable');
}

// Shared with Go admissionLua. Only charge after the existing per-number
// cooldown and hourly budget succeed. Failed sends still consume the slot.
const smsDayLua = `local used = redis.call('GET', KEYS[1])
if not used then
  redis.call('SET', KEYS[1], 1, 'PX', ARGV[2])
  return {1, tonumber(ARGV[1])-1, tonumber(ARGV[2])}
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then return redis.error_reply('invalid admission expiry') end
if tonumber(used) >= tonumber(ARGV[1]) then return {0, 0, ttl} end
local count = redis.call('INCR', KEYS[1])
return {1, tonumber(ARGV[1])-count, ttl}`;

export async function reserveSmsDay(redis: Pick<Redis, 'eval'> | undefined, phone: string): Promise<number> {
  const number = smsPhone(phone);
  if (!redis || !number) throw new Error('SMS limit unavailable');
  const key = 'neko:auth:sms-day:v1:' + sha256(number);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      redis.eval(smsDayLua, 1, key, 10, 86400000),
      new Promise<never>((_, reject) => { timer = setTimeout(reject, 1000); })
    ]);
    if (Array.isArray(result) && result.length === 3 && result.every(Number.isSafeInteger)) {
      const [allowed, remaining, ttl] = result;
      if ((allowed === 0 || allowed === 1) && remaining >= 0 && remaining < 10 && ttl >= 0 && ttl <= 86400000) {
        return allowed === 1 ? 0 : Math.max(1, Math.ceil(ttl / 1000));
      }
    }
  } catch { /* discard Redis details */ }
  finally { clearTimeout(timer); }
  throw new Error('SMS limit unavailable');
}
