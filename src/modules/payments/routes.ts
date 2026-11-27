import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { requireAuth, requireRole } from "../auth/guards.js";
import { prisma } from "../../common/prisma.js";
import { badRequest } from "../../common/errors.js";
import {
  artistPayoutSummary,
  checkout,
  expirePurchase,
  fulfilPurchase,
  markArtistReady,
  priceSelection,
  refreshArtistAccount,
  startArtistOnboarding,
  type PaymentsContext,
} from "./service.js";

const selectionSchema = z.object({
  contributionIds: z.array(z.uuid()).min(1).max(30),
});

export function paymentRoutes(app: FastifyInstance, ctx: Omit<PaymentsContext, "log">): void {
  const pctx = (log: PaymentsContext["log"]): PaymentsContext => ({ ...ctx, log });

  // Price a selection without creating anything. The frontend calls this live while the buyer picks options.
  app.post(
    "/models/:id/quote",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const { contributionIds } = selectionSchema.parse(req.body);
      const { model, quote } = await priceSelection(
        ctx.env,
        id,
        { userId: req.auth!.userId, roles: req.auth!.roles },
        contributionIds,
      );
      return reply.send({ currency: model.currency, ...quote });
    },
  );

  app.post(
    "/models/:id/checkout",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const { contributionIds } = selectionSchema.parse(req.body);
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: req.auth!.userId },
        select: { id: true, email: true, roles: true },
      });
      const outcome = await checkout(pctx(req.log), id, user, contributionIds);
      return reply.code(outcome.status === "pending" ? 201 : 200).send(outcome);
    },
  );

  app.get("/me/purchases", { preHandler: requireAuth }, async (req, reply) => {
    const rows = await prisma.purchase.findMany({
      where: { userId: req.auth!.userId, status: "paid" },
      include: {
        model: { select: { id: true, name: true } },
        items: {
          include: {
            contribution: { select: { id: true, title: true, stage: true, fileFormat: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return reply.send({
      items: rows.map((p) => ({
        id: p.id,
        model: p.model,
        subtotalCents: p.subtotalCents,
        platformFeeCents: p.platformFeeCents,
        totalCents: p.totalCents,
        currency: p.currency,
        paidAt: p.paidAt?.toISOString(),
        items: p.items.map((i) => ({
          contributionId: i.contributionId,
          title: i.contribution.title,
          stage: i.contribution.stage,
          fileFormat: i.contribution.fileFormat,
          priceCents: i.priceCents,
        })),
      })),
    });
  });

  // Artist payouts (Stripe Connect Express). Onboarding is on demand, not at sign-up:
  // earnings accumulate and are transferred as soon as the artist finishes it.
  app.get(
    "/artist/payouts",
    { preHandler: [requireAuth, requireRole("artist", "admin")] },
    async (req, reply) => {
      await refreshArtistAccount(pctx(req.log), req.auth!.userId);
      return reply.send(await artistPayoutSummary(req.auth!.userId));
    },
  );

  app.post(
    "/artist/payouts/onboarding",
    { preHandler: [requireAuth, requireRole("artist", "admin")] },
    async (req, reply) => {
      const url = await startArtistOnboarding(pctx(req.log), req.auth!.userId);
      return reply.send({ url });
    },
  );
}

/** Provider webhooks. Needs the raw body for signature verification, so it lives in its own scope. */
export function webhookRoutes(app: FastifyInstance, ctx: Omit<PaymentsContext, "log">): void {
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );
  app.post(
    "/webhooks/stripe",
    { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const signature = req.headers["stripe-signature"];
      let event;
      try {
        event = ctx.provider.parseWebhook(
          req.body as Buffer,
          typeof signature === "string" ? signature : undefined,
        );
      } catch {
        throw badRequest("Invalid webhook signature");
      }
      const full: PaymentsContext = { ...ctx, log: req.log };
      switch (event.type) {
        case "checkout.paid":
          await fulfilPurchase(full, event.purchaseId, event.paymentIntentId);
          break;
        case "checkout.expired":
          await expirePurchase(event.purchaseId);
          break;
        case "account.updated":
          await markArtistReady(full, event.accountId, event.payoutsEnabled);
          break;
        default:
          break;
      }
      return reply.send({ received: true });
    },
  );
}
