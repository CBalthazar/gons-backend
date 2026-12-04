import type { FastifyBaseLogger } from "fastify";
import { prisma } from "../../common/prisma.js";
import { conflict, notFound } from "../../common/errors.js";
import type { Env } from "../../env.js";
import {
  buildGraph,
  computeQuote,
  resolveSelection,
  type FeeConfig,
  type Graph,
  type Quote,
} from "../catalog/pricing.js";
import { ownedContributionIds, type Viewer } from "../catalog/service.js";
import type { PaymentProvider } from "./provider.js";

export interface PaymentsContext {
  env: Env;
  provider: PaymentProvider;
  log: FastifyBaseLogger;
}

export const feeConfig = (env: Env): FeeConfig => ({
  percent: env.PLATFORM_FEE_PERCENT,
  minCents: env.PLATFORM_FEE_MIN_CENTS,
});

/** Published contributions of a model as a graph. A node whose base is not published is simply unreachable. */
export async function loadPublishedGraph(modelId: string): Promise<Graph> {
  const rows = await prisma.contribution.findMany({
    where: { modelId, status: "published" },
    select: {
      id: true,
      stage: true,
      priceCents: true,
      authorId: true,
      parents: { select: { parentId: true } },
    },
  });
  return buildGraph(
    rows.map((r) => ({
      id: r.id,
      stage: r.stage,
      priceCents: r.priceCents,
      authorId: r.authorId,
      parentIds: r.parents.map((p) => p.parentId),
    })),
  );
}

export interface PricedSelection {
  model: { id: string; name: string; currency: string };
  quote: Quote;
}

/** Validates the buyer's selection against the model's graph and prices it for them. */
export async function priceSelection(
  env: Env,
  modelId: string,
  viewer: Viewer,
  targetIds: string[],
): Promise<PricedSelection> {
  const model = await prisma.model.findUnique({
    where: { id: modelId },
    select: { id: true, name: true, currency: true, status: true },
  });
  if (model?.status !== "published") throw notFound("Model not found");
  const graph = await loadPublishedGraph(modelId);
  const ids = resolveSelection(graph, targetIds);
  const owned = await ownedContributionIds(viewer, ids);
  return { model, quote: computeQuote(graph, ids, owned, feeConfig(env)) };
}

export interface CheckoutOutcome {
  status: "owned" | "paid" | "pending";
  purchaseId?: string;
  /** Hosted payment page to send the buyer to (status "pending"). */
  url?: string | undefined;
}

/**
 * Creates the order for a selection and starts payment.
 * The prices come from the database at this instant and are snapshotted on the order.
 */
export async function checkout(
  ctx: PaymentsContext,
  modelId: string,
  user: { id: string; email: string; roles: string[] },
  targetIds: string[],
): Promise<CheckoutOutcome> {
  const { model, quote } = await priceSelection(
    ctx.env,
    modelId,
    { userId: user.id, roles: user.roles },
    targetIds,
  );
  const toBuy = quote.lines.filter((l) => !l.owned);
  if (toBuy.length === 0) return { status: "owned" };

  const purchase = await prisma.purchase.create({
    data: {
      userId: user.id,
      modelId,
      currency: model.currency,
      subtotalCents: quote.subtotalCents,
      platformFeeCents: quote.platformFeeCents,
      totalCents: quote.totalCents,
      items: {
        create: toBuy.map((l) => ({
          contributionId: l.contributionId,
          artistId: l.authorId,
          priceCents: l.chargedCents,
        })),
      },
    },
    include: { items: { include: { contribution: { select: { title: true, stage: true } } } } },
  });

  const base = ctx.env.FRONTEND_URL.replace(/\/$/, "");
  const result = await ctx.provider.createCheckout({
    purchaseId: purchase.id,
    customerEmail: user.email,
    currency: model.currency,
    lines: [
      ...purchase.items.map((i) => ({
        name: `${model.name} — ${i.contribution.title} (${i.contribution.stage})`,
        amountCents: i.priceCents,
      })),
      ...(purchase.platformFeeCents > 0
        ? [{ name: "Platform fee", amountCents: purchase.platformFeeCents }]
        : []),
    ],
    successUrl: `${base}/models/${modelId}?checkout=success`,
    cancelUrl: `${base}/models/${modelId}?checkout=cancelled`,
  });

  if (result.immediate) {
    await fulfilPurchase(ctx, purchase.id, null);
    return { status: "paid", purchaseId: purchase.id };
  }
  await prisma.purchase.update({
    where: { id: purchase.id },
    data: { stripeSessionId: result.sessionId },
  });
  return { status: "pending", purchaseId: purchase.id, url: result.url ?? undefined };
}

/**
 * Marks an order paid and pays the artists. Idempotent: webhooks are delivered at least once.
 */
export async function fulfilPurchase(
  ctx: PaymentsContext,
  purchaseId: string,
  paymentIntentId: string | null,
): Promise<void> {
  await prisma.purchase.updateMany({
    where: { id: purchaseId, status: { in: ["pending", "expired"] } },
    data: {
      status: "paid",
      paidAt: new Date(),
      ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
    },
  });
  await settlePayouts(ctx, { purchaseId });
}

export async function expirePurchase(purchaseId: string): Promise<void> {
  await prisma.purchase.updateMany({
    where: { id: purchaseId, status: "pending" },
    data: { status: "expired" },
  });
}

/**
 * Transfers pending artist shares of paid orders to artists whose payout account is ready.
 * Shares of artists who have not completed onboarding stay `pending` and are flushed
 * as soon as they do (see `markArtistReady`). Safe to call repeatedly.
 */
export async function settlePayouts(
  ctx: PaymentsContext,
  filter: { purchaseId?: string; artistId?: string },
): Promise<number> {
  const items = await prisma.purchaseItem.findMany({
    where: {
      payoutStatus: { in: ["pending", "failed"] },
      priceCents: { gt: 0 },
      purchase: { status: "paid", ...(filter.purchaseId ? { id: filter.purchaseId } : {}) },
      artist: {
        stripeAccountId: { not: null },
        stripePayoutsEnabled: true,
        ...(filter.artistId ? { id: filter.artistId } : {}),
      },
    },
    include: {
      purchase: { select: { id: true, currency: true, stripePaymentIntentId: true } },
      artist: { select: { stripeAccountId: true } },
      contribution: { select: { title: true } },
    },
  });
  let done = 0;
  for (const item of items) {
    try {
      const { transferId } = await ctx.provider.transfer({
        amountCents: item.priceCents,
        currency: item.purchase.currency,
        destinationAccountId: item.artist.stripeAccountId!,
        transferGroup: item.purchase.id,
        paymentIntentId: item.purchase.stripePaymentIntentId,
        idempotencyKey: `payout-${item.id}`,
        description: `GONS: ${item.contribution.title}`,
      });
      await prisma.purchaseItem.update({
        where: { id: item.id },
        data: {
          payoutStatus: "transferred",
          stripeTransferId: transferId,
          transferredAt: new Date(),
        },
      });
      done++;
    } catch (err) {
      // Stays retryable: the next flush uses the same idempotency key, so no double payment.
      ctx.log.error({ err, purchaseItemId: item.id }, "artist payout failed");
      await prisma.purchaseItem.update({
        where: { id: item.id },
        data: { payoutStatus: "failed" },
      });
    }
  }
  return done;
}

/** Called when a connected account becomes ready: records it and pays out everything that was waiting. */
export async function markArtistReady(
  ctx: PaymentsContext,
  accountId: string,
  ready: boolean,
): Promise<void> {
  const artist = await prisma.user.findUnique({
    where: { stripeAccountId: accountId },
    select: { id: true, stripePayoutsEnabled: true },
  });
  if (!artist) return;
  if (artist.stripePayoutsEnabled !== ready) {
    await prisma.user.update({
      where: { id: artist.id },
      data: { stripePayoutsEnabled: ready },
    });
  }
  if (ready) await settlePayouts(ctx, { artistId: artist.id });
}

export interface ArtistPayoutSummary {
  connected: boolean;
  payoutsEnabled: boolean;
  /** Earned and waiting for the artist to finish payout setup (or for a retry). */
  pendingCents: number;
  paidCents: number;
  currency: string;
}

export async function artistPayoutSummary(
  artistId: string,
): Promise<ArtistPayoutSummary> {
  const [user, grouped] = await Promise.all([
    prisma.user.findUniqueOrThrow({
      where: { id: artistId },
      select: { stripeAccountId: true, stripePayoutsEnabled: true },
    }),
    prisma.purchaseItem.groupBy({
      by: ["payoutStatus"],
      where: { artistId, purchase: { status: "paid" } },
      _sum: { priceCents: true },
    }),
  ]);
  const sum = (s: string[]) =>
    grouped
      .filter((g) => s.includes(g.payoutStatus))
      .reduce((a, g) => a + (g._sum.priceCents ?? 0), 0);
  return {
    connected: user.stripeAccountId !== null,
    payoutsEnabled: user.stripePayoutsEnabled,
    pendingCents: sum(["pending", "failed"]),
    paidCents: sum(["transferred"]),
    currency: "EUR",
  };
}

/** Creates (once) the artist's connected account and returns a fresh hosted onboarding link. */
export async function startArtistOnboarding(
  ctx: PaymentsContext,
  artistId: string,
): Promise<string> {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: artistId },
    select: { id: true, email: true, stripeAccountId: true },
  });
  let accountId = user.stripeAccountId;
  if (!accountId) {
    accountId = await ctx.provider.createArtistAccount({ id: user.id, email: user.email });
    // Two concurrent calls must not create two accounts: keep the first one stored.
    const claimed = await prisma.user.updateMany({
      where: { id: user.id, stripeAccountId: null },
      data: { stripeAccountId: accountId },
    });
    if (claimed.count === 0) {
      const fresh = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { stripeAccountId: true },
      });
      accountId = fresh.stripeAccountId;
    }
  }
  if (!accountId) throw conflict("Payout account could not be created");
  const base = ctx.env.FRONTEND_URL.replace(/\/$/, "");
  const url = await ctx.provider.createOnboardingLink(accountId, {
    refreshUrl: `${base}/dashboard?payouts=refresh`,
    returnUrl: `${base}/dashboard?payouts=return`,
  });
  // The mock driver has no hosted page: the account is immediately ready.
  if (ctx.provider.name === "mock") await markArtistReady(ctx, accountId, true);
  return url;
}

/** Re-checks the artist's account with the provider (used when they come back from onboarding). */
export async function refreshArtistAccount(
  ctx: PaymentsContext,
  artistId: string,
): Promise<void> {
  const u = await prisma.user.findUniqueOrThrow({
    where: { id: artistId },
    select: { stripeAccountId: true },
  });
  if (!u.stripeAccountId) return;
  await markArtistReady(ctx, u.stripeAccountId, await ctx.provider.isAccountReady(u.stripeAccountId));
}
