import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import type { Env } from "../../env.js";

export interface CheckoutLine {
  name: string;
  amountCents: number;
}

export interface CheckoutInput {
  purchaseId: string;
  customerEmail: string;
  currency: string;
  lines: CheckoutLine[];
  successUrl: string;
  cancelUrl: string;
}

export interface CheckoutResult {
  sessionId: string | null;
  /** Hosted payment page. Null when the order was settled without a redirect (mock driver). */
  url: string | null;
  /** True if no further buyer action is needed: the caller must fulfil the order right away. */
  immediate: boolean;
}

export interface TransferInput {
  amountCents: number;
  currency: string;
  destinationAccountId: string;
  transferGroup: string;
  paymentIntentId: string | null;
  idempotencyKey: string;
  description: string;
}

/** Provider-agnostic webhook events the app cares about. */
export type PaymentEvent =
  | { type: "checkout.paid"; sessionId: string; purchaseId: string; paymentIntentId: string | null }
  | { type: "checkout.expired"; sessionId: string; purchaseId: string }
  | { type: "account.updated"; accountId: string; payoutsEnabled: boolean }
  | { type: "ignored" };

export interface PaymentProvider {
  readonly name: "mock" | "stripe";
  createCheckout(input: CheckoutInput): Promise<CheckoutResult>;
  /** Moves an artist's share to their connected account. Idempotent per `idempotencyKey`. */
  transfer(input: TransferInput): Promise<{ transferId: string }>;
  createArtistAccount(user: { id: string; email: string }): Promise<string>;
  createOnboardingLink(
    accountId: string,
    urls: { refreshUrl: string; returnUrl: string },
  ): Promise<string>;
  isAccountReady(accountId: string): Promise<boolean>;
  /** Verifies the signature of a raw webhook body and normalizes the event. Throws if invalid. */
  parseWebhook(rawBody: Buffer, signature: string | undefined): PaymentEvent;
}

/** Dev/test driver: orders are settled instantly, nothing is charged, transfers are fake. */
export function mockProvider(): PaymentProvider {
  return {
    name: "mock",
    async createCheckout() {
      return { sessionId: null, url: null, immediate: true };
    },
    async transfer(input) {
      return { transferId: `mock_tr_${input.idempotencyKey}` };
    },
    async createArtistAccount(user) {
      return `acct_mock_${user.id.slice(0, 8)}_${randomUUID().slice(0, 4)}`;
    },
    async createOnboardingLink(_id, urls) {
      return urls.returnUrl;
    },
    async isAccountReady() {
      return true;
    },
    parseWebhook() {
      throw new Error("Webhooks are not available with the mock payment driver");
    },
  };
}

const ACCOUNT_READY = (a: Stripe.Account): boolean =>
  a.capabilities?.transfers === "active" && a.payouts_enabled === true;

/**
 * Stripe Connect, "separate charges and transfers":
 *  1. the buyer pays the platform once through Stripe Checkout;
 *  2. once paid, the platform transfers each artist's share to their Express connected account.
 */
export function stripeProvider(env: Env): PaymentProvider {
  const stripe = new Stripe(env.STRIPE_SECRET_KEY!);
  return {
    name: "stripe",
    async createCheckout(input) {
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        customer_email: input.customerEmail,
        client_reference_id: input.purchaseId,
        metadata: { purchaseId: input.purchaseId },
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        line_items: input.lines.map((l) => ({
          quantity: 1,
          price_data: {
            currency: input.currency.toLowerCase(),
            unit_amount: l.amountCents,
            product_data: { name: l.name },
          },
        })),
        payment_intent_data: {
          transfer_group: input.purchaseId,
          metadata: { purchaseId: input.purchaseId },
        },
      });
      return { sessionId: session.id, url: session.url, immediate: false };
    },
    async transfer(input) {
      let sourceTransaction: string | undefined;
      if (input.paymentIntentId) {
        const pi = await stripe.paymentIntents.retrieve(input.paymentIntentId);
        const charge = pi.latest_charge;
        sourceTransaction = typeof charge === "string" ? charge : charge?.id;
      }
      const t = await stripe.transfers.create(
        {
          amount: input.amountCents,
          currency: input.currency.toLowerCase(),
          destination: input.destinationAccountId,
          transfer_group: input.transferGroup,
          description: input.description,
          ...(sourceTransaction ? { source_transaction: sourceTransaction } : {}),
        },
        { idempotencyKey: input.idempotencyKey },
      );
      return { transferId: t.id };
    },
    async createArtistAccount(user) {
      const account = await stripe.accounts.create({
        type: "express",
        email: user.email,
        capabilities: { transfers: { requested: true } },
        // Artists only receive money from the platform: no card payments on their account.
        tos_acceptance: { service_agreement: "recipient" },
        metadata: { userId: user.id },
      });
      return account.id;
    },
    async createOnboardingLink(accountId, urls) {
      const link = await stripe.accountLinks.create({
        account: accountId,
        type: "account_onboarding",
        refresh_url: urls.refreshUrl,
        return_url: urls.returnUrl,
      });
      return link.url;
    },
    async isAccountReady(accountId) {
      return ACCOUNT_READY(await stripe.accounts.retrieve(accountId));
    },
    parseWebhook(rawBody, signature) {
      if (!signature) throw new Error("Missing Stripe-Signature header");
      const event = stripe.webhooks.constructEvent(
        rawBody,
        signature,
        env.STRIPE_WEBHOOK_SECRET!,
      );
      switch (event.type) {
        case "checkout.session.completed":
        case "checkout.session.async_payment_succeeded": {
          const s = event.data.object;
          const purchaseId = s.metadata?.purchaseId ?? s.client_reference_id;
          if (!purchaseId || s.payment_status !== "paid") return { type: "ignored" };
          const pi = typeof s.payment_intent === "string" ? s.payment_intent : (s.payment_intent?.id ?? null);
          return { type: "checkout.paid", sessionId: s.id, purchaseId, paymentIntentId: pi };
        }
        case "checkout.session.expired": {
          const s = event.data.object;
          const purchaseId = s.metadata?.purchaseId ?? s.client_reference_id;
          if (!purchaseId) return { type: "ignored" };
          return { type: "checkout.expired", sessionId: s.id, purchaseId };
        }
        case "account.updated": {
          const a = event.data.object;
          return { type: "account.updated", accountId: a.id, payoutsEnabled: ACCOUNT_READY(a) };
        }
        default:
          return { type: "ignored" };
      }
    },
  };
}

export function buildPaymentProvider(env: Env): PaymentProvider {
  return env.PAYMENT_DRIVER === "stripe" ? stripeProvider(env) : mockProvider();
}
