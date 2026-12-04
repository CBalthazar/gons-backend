import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Env } from "../../env.js";
import type { Storage } from "../storage/storage.js";
import { requireAuth } from "../auth/guards.js";
import { prisma } from "../../common/prisma.js";
import { forbidden, notFound, HttpError } from "../../common/errors.js";
import { canAccessFile, isStaff } from "../catalog/service.js";
import { FORMATS } from "../storage/formats.js";
import { applyFingerprint, makeFingerprint } from "./fingerprint.js";

const VIEW_LINK_TTL_SECONDS = 300;

/**
 * File delivery. Model files are never public and never served by a long-lived URL:
 *
 *  1. the client asks for a link (auth + entitlement + daily quota are checked here);
 *  2. the link is an unguessable one-time token, valid for a few seconds (download) or minutes (3D view);
 *  3. every delivery goes through the API, which embeds a per-delivery fingerprint in the file
 *     and records who received what (DownloadLog).
 */
export function downloadRoutes(
  app: FastifyInstance,
  env: Env,
  storage: Storage,
): void {
  const loadForDelivery = async (
    id: string,
    viewer: { userId: string; roles: string[] },
  ) => {
    const c = await prisma.contribution.findUnique({
      where: { id },
      include: { model: { select: { id: true, name: true, status: true } } },
    });
    if (!c) throw notFound("Not found");
    const privileged = c.authorId === viewer.userId || isStaff(viewer);
    if (!privileged && (c.status !== "published" || c.model.status !== "published"))
      throw notFound("Not found");
    if (!(await canAccessFile(c, viewer))) throw forbidden("Purchase required");
    return c;
  };

  const createLink = (kind: "download" | "view") =>
    async (
      req: import("fastify").FastifyRequest,
      reply: import("fastify").FastifyReply,
    ) => {
      const { id } = req.params as { id: string };
      const viewer = { userId: req.auth!.userId, roles: req.auth!.roles };
      const c = await loadForDelivery(id, viewer);

      if (kind === "download") {
        const since = new Date(Date.now() - 24 * 3600 * 1000);
        const recent = await prisma.downloadLog.count({
          where: { userId: viewer.userId, contributionId: id, kind, createdAt: { gte: since } },
        });
        if (recent >= env.MAX_DOWNLOADS_PER_DAY)
          throw new HttpError(429, "Daily download limit reached for this file");
      }

      const purchase = await prisma.purchaseItem.findFirst({
        where: { contributionId: id, purchase: { userId: viewer.userId, status: "paid" } },
        select: { purchaseId: true },
      });
      const deliveryId = randomUUID();
      await prisma.downloadLog.create({
        data: {
          id: deliveryId,
          userId: viewer.userId,
          contributionId: id,
          purchaseId: purchase?.purchaseId ?? null,
          fingerprint: makeFingerprint(env.JWT_SECRET, deliveryId),
          kind,
          ip: req.ip,
        },
      });
      const base = env.PUBLIC_BASE_URL.replace(/\/$/, "") + env.API_PREFIX;
      return reply.send({
        url: `${base}/files/${deliveryId}`,
        format: c.fileFormat,
        viewer: FORMATS[c.fileFormat]?.viewer ?? "none",
        expiresInSeconds:
          kind === "view" ? VIEW_LINK_TTL_SECONDS : env.DOWNLOAD_LINK_TTL,
      });
    };

  app.post(
    "/contributions/:id/download-link",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    createLink("download"),
  );

  // Entitled 3D preview. Not counted against the download quota.
  app.post(
    "/contributions/:id/view-link",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
    },
    createLink("view"),
  );

  // The delivery itself. The token is the credential, so it must be unguessable (uuid v4),
  // short-lived, and for downloads usable once.
  app.get(
    "/files/:token",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const { token } = req.params as { token: string };
      if (!/^[0-9a-f-]{36}$/.test(token)) throw notFound("Invalid or expired link");
      const row = await prisma.downloadLog.findUnique({ where: { id: token } });
      if (!row) throw notFound("Invalid or expired link");

      const ttl = row.kind === "view" ? VIEW_LINK_TTL_SECONDS : env.DOWNLOAD_LINK_TTL;
      const expired = Date.now() - row.createdAt.getTime() > ttl * 1000;
      if (expired) throw notFound("Invalid or expired link");

      if (row.kind === "download") {
        // Atomic single-use: only one request can flip usedAt from null.
        const claimed = await prisma.downloadLog.updateMany({
          where: { id: token, usedAt: null },
          data: { usedAt: new Date() },
        });
        if (claimed.count === 0) throw notFound("Invalid or expired link");
      } else if (!row.usedAt) {
        await prisma.downloadLog.update({ where: { id: token }, data: { usedAt: new Date() } });
      }

      const c = await prisma.contribution.findUnique({
        where: { id: row.contributionId },
        include: { model: { select: { name: true, authorId: true } } },
      });
      if (!c) throw notFound("Not found");

      const raw = await storage.read(c.fileKey);
      const body = applyFingerprint(c.fileFormat, raw, row.fingerprint);
      const spec = FORMATS[c.fileFormat];
      const safe = (s: string) => s.replace(/[^\w.-]+/g, "_").slice(0, 80);
      const filename = `${safe(c.model.name)}-${safe(c.title)}.${c.fileFormat}`;

      if (row.kind === "download" && c.authorId !== row.userId) {
        await prisma.model.update({
          where: { id: c.modelId },
          data: { downloadCount: { increment: 1 } },
        });
      }

      reply
        .header("Content-Type", spec?.mime ?? "application/octet-stream")
        .header("Content-Length", body.length)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff");
      if (row.kind === "download") {
        reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      }
      return reply.send(body);
    },
  );
}
