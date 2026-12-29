import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import quota from '../../../specifications/requirements/ai-model-quota.json' with { type: 'json' };

export type SubscriptionStatus = 'pending_payment' | 'active' | 'past_due' | 'cancel_at_period_end' | 'canceled' | 'expired';
export type SandboxAction = 'start' | 'activate' | 'cancel';

interface Order {
  id: string;
  status: SubscriptionStatus;
  periodStart: number | null;
  periodEnd: number | null;
}

interface Invoice {
  reference: string;
  issuedAt: number;
  amount: 0;
}

interface Account {
  order: Order;
  invoices: Invoice[];
}

export class BillingError extends Error {
  constructor(readonly statusCode: 400 | 401 | 403 | 409 | 413 | 501 | 503) {
    super(statusCode === 501 ? 'Billing sandbox disabled' : 'Sandbox request rejected');
  }
}

const transitions: Record<SubscriptionStatus, readonly SubscriptionStatus[]> = {
  pending_payment: ['active'],
  active: ['past_due', 'cancel_at_period_end', 'canceled', 'expired'],
  past_due: ['canceled', 'expired'],
  cancel_at_period_end: ['canceled', 'expired'],
  canceled: [],
  expired: [],
};
const periodDays = 30;
const plans = { Free: quota.actorLimit, Pro: Math.min(quota.actorLimit * 3, quota.serviceLimit) } as const;
export const maxWebhookBytes = 4096;

export function resolveSandboxQuota(order: Order | null, now = Date.now()) {
  const pro = order && (order.status === 'active' || order.status === 'cancel_at_period_end')
    && order.periodStart !== null && order.periodStart <= now && order.periodEnd !== null && now < order.periodEnd;
  const plan = pro ? 'Pro' : 'Free';
  return { plan, actorLimit: plans[plan], windowSeconds: quota.windowMilliseconds / 1000, byok: true } as const;
}

interface WebhookEvent {
  webhook_event_id: string;
  order_id: string;
  status: SubscriptionStatus;
}

function parseEvent(raw: Buffer): WebhookEvent {
  let event: unknown;
  try {
    event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new BillingError(400);
  }
  if (!event || typeof event !== 'object' || Object.keys(event).length !== 3 ||
    !('webhook_event_id' in event) || typeof event.webhook_event_id !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(event.webhook_event_id) ||
    !('order_id' in event) || typeof event.order_id !== 'string' || !/^[0-9a-f-]{36}$/.test(event.order_id) ||
    !('status' in event) || typeof event.status !== 'string' || !Object.hasOwn(transitions, event.status)) {
    throw new BillingError(400);
  }
  return event as WebhookEvent;
}

// Process-local sandbox only. No network, payment credentials, SQL or live quota mutations.
export class SandboxBilling {
  readonly #key: Buffer;
  readonly #clock: () => number;
  readonly #accounts = new Map<number, Account>();
  readonly #owners = new Map<string, number>();
  readonly #events = new Map<string, string>();

  constructor(secret: string | Buffer, clock: () => number = Date.now) {
    if (Buffer.byteLength(secret) < 32) throw new BillingError(501);
    this.#key = Buffer.from(secret);
    this.#clock = clock;
  }

  #signature(timestamp: string, raw: Buffer): Buffer {
    return createHmac('sha256', this.#key).update(timestamp + '.').update(raw).digest();
  }

  #current(userId: number, now: number): Account | undefined {
    if (!Number.isSafeInteger(userId) || userId < 1) throw new BillingError(403);
    const account = this.#accounts.get(userId);
    const order = account?.order;
    if (order && order.periodEnd !== null && now >= order.periodEnd && transitions[order.status].includes('expired')) {
      order.status = 'expired';
    }
    return account;
  }

  snapshot(userId: number) {
    const now = this.#clock();
    const account = this.#current(userId, now);
    return {
      sandbox: true as const, periodDays, plans: { ...plans },
      order: account ? { ...account.order } : null,
      quota: resolveSandboxQuota(account?.order ?? null, now),
      invoices: account?.invoices.map(invoice => ({ ...invoice })) ?? [],
    };
  }

  // The account route exposes only these actions. The owner comes from a verified session.
  act(userId: number, action: SandboxAction, orderId?: string) {
    const account = this.#current(userId, this.#clock());
    if (action === 'start') {
      if (account && !['expired', 'canceled'].includes(account.order.status)) throw new BillingError(409);
      const order: Order = { id: randomUUID(), status: 'pending_payment', periodStart: null, periodEnd: null };
      if (account) this.#owners.delete(account.order.id);
      this.#accounts.set(userId, { order, invoices: account?.invoices ?? [] });
      this.#owners.set(order.id, userId);
    } else {
      if (action !== 'activate' && action !== 'cancel') throw new BillingError(400);
      if (!account || account.order.id !== orderId) throw new BillingError(409);
      const status = action === 'activate' ? 'active' : 'cancel_at_period_end';
      const raw = Buffer.from(JSON.stringify({ webhook_event_id: randomUUID(), order_id: orderId, status }));
      const timestamp = String(Math.floor(this.#clock() / 1000));
      this.webhook(raw, timestamp, this.#signature(timestamp, raw).toString('hex'));
    }
    return this.snapshot(userId);
  }

  // HMAC-SHA256 over ASCII Unix seconds, a dot, then the exact request bytes.
  webhook(raw: Buffer, timestamp: string, signature: string) {
    const now = this.#clock();
    if (raw.length > maxWebhookBytes) throw new BillingError(413);
    if (!/^[1-9][0-9]{9}$/.test(timestamp) || Math.abs(Math.floor(now / 1000) - Number(timestamp)) > 300 ||
      !/^[0-9a-f]{64}$/.test(signature) ||
      !timingSafeEqual(this.#signature(timestamp, raw), Buffer.from(signature, 'hex'))) {
      throw new BillingError(401);
    }

    const { webhook_event_id: eventId, order_id: id, status } = parseEvent(raw);
    // Keep deduplication, transition and invoice creation synchronous in one JS turn.
    const identity = id + ':' + status;
    const previous = this.#events.get(eventId);
    if (previous !== undefined) {
      if (previous !== identity) throw new BillingError(409);
      return { duplicate: true };
    }
    const userId = this.#owners.get(id);
    const account = userId === undefined ? undefined : this.#current(userId, now);
    if (!account || account.order.id !== id || !transitions[account.order.status].includes(status)) {
      throw new BillingError(409);
    }
    if (this.#events.size >= 50_000) throw new BillingError(503);
    if (status === 'active') {
      account.order.periodStart = now;
      account.order.periodEnd = now + periodDays * 86_400_000;
      account.invoices.unshift({ reference: 'SB-' + id.slice(-8), issuedAt: now, amount: 0 });
      account.invoices.length = Math.min(24, account.invoices.length);
    }
    account.order.status = status;
    this.#events.set(eventId, identity);
    return { duplicate: false };
  }
}

export type SandboxView = ReturnType<SandboxBilling['snapshot']>;

let instance: SandboxBilling | undefined;
export function billingSandbox(): SandboxBilling {
  if (process.env.NEKO_BILLING_SANDBOX_ENABLE !== '1') throw new BillingError(501);
  // Without an explicit secret only in-process simulated callbacks can sign events.
  return instance ??= new SandboxBilling(process.env.NEKO_BILLING_SANDBOX_WEBHOOK_SECRET ?? randomBytes(32));
}
