import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Storage } from "../storage/storage.js";
import { requireAuth, requireRole } from "../auth/guards.js";
import { prisma } from "../../common/prisma.js";
import { conflict, notFound } from "../../common/errors.js";
import { toContributionDTO, toModel3D } from "../catalog/service.js";

const decisionSchema = z.object({ reason: z.string().max(2000).optional() });
const staff = [requireAuth, requireRole("moderator", "admin")];
const authorSelect = { select: { id: true, username: true, avatarUrl: true } };
const contributionSummary = {
  select: { id: true, stage: true, fileFormat: true, fileSizeBytes: true, status: true },
};

export function moderationRoutes(
  app: FastifyInstance,
  _env: unknown,
  storage: Storage,
): void {
  // New assets waiting for review (the base contribution is reviewed with the model).
  app.get("/moderation/queue", { preHandler: staff }, async (_req, reply) => {
    const rows = await prisma.model.findMany({
      where: { status: "pending" },
      include: { author: authorSelect, contributions: contributionSummary },
      orderBy: { createdAt: "asc" },
      take: 100,
    });
    return reply.send({
      items: await Promise.all(rows.map((m) => toModel3D(m, storage))),
      total: rows.length,
    });
  });

  for (const decision of ["approve", "reject"] as const) {
    app.post(
      `/moderation/:id/${decision}`,
      { preHandler: staff },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        const { reason } = decisionSchema.parse(req.body ?? {});
        const model = await prisma.model.findUnique({ where: { id } });
        if (!model) throw notFound("Model not found");
        const status = decision === "approve" ? "published" : "rejected";
        const [updated] = await prisma.$transaction([
          prisma.model.update({
            where: { id },
            data: { status },
            include: { author: authorSelect, contributions: contributionSummary },
          }),
          // The author's pending base contributions are reviewed together with the model.
          prisma.contribution.updateMany({
            where: {
              modelId: id,
              status: "pending",
              authorId: model.authorId,
              stage: "model",
            },
            data: { status },
          }),
          prisma.moderationAction.create({
            data: {
              modelId: id,
              moderatorId: req.auth!.userId,
              decision,
              reason: reason ?? null,
            },
          }),
        ]);
        return reply.send(await toModel3D(updated, storage));
      },
    );
  }

  // Contributions (layers/alternatives) on already published models.
  app.get(
    "/moderation/contributions",
    { preHandler: staff },
    async (_req, reply) => {
      const rows = await prisma.contribution.findMany({
        where: { status: "pending", model: { status: "published" } },
        include: {
          author: authorSelect,
          parents: { select: { parentId: true } },
          model: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: "asc" },
        take: 100,
      });
      return reply.send({
        items: await Promise.all(
          rows.map(async (c) => ({
            ...(await toContributionDTO(c, storage)),
            modelName: c.model.name,
          })),
        ),
        total: rows.length,
      });
    },
  );

  for (const decision of ["approve", "reject"] as const) {
    app.post(
      `/moderation/contributions/:id/${decision}`,
      { preHandler: staff },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        const { reason } = decisionSchema.parse(req.body ?? {});
        const c = await prisma.contribution.findUnique({
          where: { id },
          include: { parents: { include: { parent: { select: { status: true } } } } },
        });
        if (!c) throw notFound("Contribution not found");
        if (c.status !== "pending") throw conflict("Contribution already reviewed");
        // A layer is only meaningful on top of published work.
        if (
          decision === "approve" &&
          c.parents.some((p) => p.parent.status !== "published")
        )
          throw conflict("Approve the work this builds on first");
        const status = decision === "approve" ? "published" : "rejected";
        const [updated] = await prisma.$transaction([
          prisma.contribution.update({
            where: { id },
            data: { status },
            include: {
              author: authorSelect,
              parents: { select: { parentId: true } },
            },
          }),
          prisma.moderationAction.create({
            data: {
              modelId: c.modelId,
              contributionId: id,
              moderatorId: req.auth!.userId,
              decision,
              reason: reason ?? null,
            },
          }),
        ]);
        return reply.send(await toContributionDTO(updated, storage));
      },
    );
  }
}
