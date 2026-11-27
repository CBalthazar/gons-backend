import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import type { Env } from "../../env.js";
import { mockProvider, stripeProvider } from "./provider.js";

const SECRET = "whsec_test_secret";
const env = {
  PAYMENT_DRIVER: "stripe",
  STRIPE_SECRET_KEY: "sk_test_dummy",
  STRIPE_WEBHOOK_SECRET: SECRET,
} as Env;

const signed = (payload: object) => {
  const body = JSON.stringify(payload);
  const header = new Stripe("sk_test_dummy").webhooks.generateTestHeaderString({
    payload: body,
    secret: SECRET,
  });
  return { body: Buffer.from(body), header };
};

describe("stripe webhook parsing", () => {
  const provider = stripeProvider(env);

  it("maps a paid checkout session to a paid event", () => {
    const { body, header } = signed({
      id: "evt_1",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          object: "checkout.session",
          payment_status: "paid",
          payment_intent: "pi_1",
          metadata: { purchaseId: "p-1" },
        },
      },
    });
    expect(provider.parseWebhook(body, header)).toEqual({
      type: "checkout.paid",
      sessionId: "cs_1",
      purchaseId: "p-1",
      paymentIntentId: "pi_1",
    });
  });

  it("ignores a completed session that is not paid yet (async payment methods)", () => {
    const { body, header } = signed({
      id: "evt_2",
      object: "event",
      type: "checkout.session.completed",
      data: { object: { id: "cs_2", payment_status: "unpaid", metadata: { purchaseId: "p-2" } } },
    });
    expect(provider.parseWebhook(body, header)).toEqual({ type: "ignored" });
  });

  it("reports whether a connected account can receive transfers", () => {
    const event = (transfers: string, payouts: boolean) =>
      signed({
        id: "evt_3",
        object: "event",
        type: "account.updated",
        data: {
          object: { id: "acct_1", object: "account", payouts_enabled: payouts, capabilities: { transfers } },
        },
      });
    const ready = event("active", true);
    expect(provider.parseWebhook(ready.body, ready.header)).toEqual({
      type: "account.updated",
      accountId: "acct_1",
      payoutsEnabled: true,
    });
    const pending = event("pending", false);
    expect(provider.parseWebhook(pending.body, pending.header)).toMatchObject({ payoutsEnabled: false });
  });

  it("rejects a forged or missing signature, and a tampered body", () => {
    const { body, header } = signed({ id: "evt_4", object: "event", type: "checkout.session.expired", data: { object: {} } });
    expect(() => provider.parseWebhook(body, "t=1,v1=deadbeef")).toThrow();
    expect(() => provider.parseWebhook(body, undefined)).toThrow();
    expect(() => provider.parseWebhook(Buffer.concat([body, Buffer.from(" ")]), header)).toThrow();
  });
});

describe("mock provider", () => {
  it("settles orders immediately and has no webhook", async () => {
    const p = mockProvider();
    expect(await p.createCheckout({ purchaseId: "p", customerEmail: "a@b.c", currency: "EUR", lines: [], successUrl: "", cancelUrl: "" })).toMatchObject({ immediate: true, url: null });
    expect(() => p.parseWebhook(Buffer.alloc(0), "x")).toThrow();
  });
});
