import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Env } from "../../env.js";
import { requireAuth, requireRole } from "../auth/guards.js";
import {
  catalogQuerySchema,
  contributionFieldsSchema,
  parseIdList,
  parseTags,
  uploadFieldsSchema,
} from "./schemas.js";
import {
  getModel,
  listModels,
  toContributionDTO,
  toModel3D,
} from "./service.js";
import { assertValidParents, buildGraph, type Stage } from "./pricing.js";
import type { Storage } from "../storage/storage.js";
import {
  assertValidAsset,
  assertValidPreview,
  SUPPORTED_EXTENSIONS,
  type FormatSpec,
} from "../storage/formats.js";
import { prisma } from "../../common/prisma.js";
import { badRequest, notFound } from "../../common/errors.js";

const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;

interface ParsedUpload {
  fields: Record<string, string>;
  file: { name: string; buf: Buffer; spec: FormatSpec };
  preview?: { buf: Buffer; spec: FormatSpec };
}

/** Reads a multipart upload (`file`, optional `preview`, text fields) and validates the files' content. */
async function readUpload(req: FastifyRequest, env: Env): Promise<ParsedUpload> {
  const fields: Record<string, string> = {};
  let file: { name: string; buf: Buffer } | undefined;
  let preview: { name: string; buf: Buffer } | undefined;
  for await (const part of req.parts()) {
    if (part.type === "file") {
      const buf = await part.toBuffer();
      if (part.file.truncated) throw badRequest("File exceeds the size limit");
      if (part.fieldname === "file") file = { name: part.filename, buf };
      else if (part.fieldname === "preview") preview = { name: part.filename, buf };
    } else {
      fields[part.fieldname] = String(part.value);
    }
  }
  if (!file) throw badRequest("Missing 'file'");
  const spec = assertValidAsset(file.name, file.buf, env.MAX_MODEL_BYTES);
  return {
    fields,
    file: { ...file, spec },
    ...(preview
      ? {
          preview: {
            buf: preview.buf,
            spec: assertValidPreview(preview.name, preview.buf, MAX_PREVIEW_BYTES),
          },
        }
      : {}),
  };
}

const authorSelect = { select: { id: true, username: true, avatarUrl: true } };

export function catalogRoutes(
  app: FastifyInstance,
  env: Env,
  storage: Storage,
): void {
  app.get("/formats", async (_req, reply) =>
    reply.send({
      extensions: SUPPORTED_EXTENSIONS,
      maxBytes: env.MAX_MODEL_BYTES,
    }),
  );

  app.get("/models", async (req, reply) => {
    const query = catalogQuerySchema.parse(req.query);
    return reply.send(await listModels(query, storage));
  });

  app.get("/models/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    let viewer: { userId: string; roles: string[] } | undefined;
    const header = req.headers.authorization;
    if (header?.startsWith("Bearer ")) {
      // Best-effort: public route, but authors/moderators may preview pending models.
      try {
        const { verifyAccessToken } = await import("../auth/tokens.js");
        const p = await verifyAccessToken(header.slice(7));
        viewer = { userId: p.sub, roles: p.roles };
      } catch {
        /* remain anonymous */
      }
    }
    return reply.send(await getModel(id, storage, viewer));
  });

  // New asset: creates the model and its base contribution (stage "model").
  app.post(
    "/models",
    { preHandler: [requireAuth, requireRole("artist", "admin")] },
    async (req, reply) => {
      const { fields, file, preview } = await readUpload(req, env);
      const parsed = uploadFieldsSchema.parse({
        name: fields.name,
        description: fields.description,
        priceCents: fields.priceCents,
        currency: fields.currency,
        license: fields.license,
        tags: fields.tags,
      });

      const id = randomUUID();
      const fileKey = `models/${id}/${id}.${file.spec.ext}`;
      await storage.save(fileKey, file.buf, file.spec.mime);
      let previewKey: string | null = null;
      if (preview) {
        previewKey = `previews/${id}`;
        await storage.save(previewKey, preview.buf, preview.spec.mime);
      }

      const created = await prisma.model.create({
        data: {
          id,
          name: parsed.name,
          description: parsed.description ?? null,
          previewKey,
          priceCents: parsed.priceCents,
          currency: parsed.currency,
          license: parsed.license as never,
          tags: parseTags(parsed.tags),
          status: "pending",
          authorId: req.auth!.userId,
          contributions: {
            create: {
              id,
              authorId: req.auth!.userId,
              stage: "model",
              title: parsed.name,
              description: parsed.description ?? null,
              priceCents: parsed.priceCents,
              fileKey,
              fileFormat: file.spec.ext,
              fileSizeBytes: file.buf.length,
              previewKey,
              status: "pending",
            },
          },
        },
        include: {
          author: authorSelect,
          contributions: {
            select: {
              id: true,
              stage: true,
              fileFormat: true,
              fileSizeBytes: true,
              status: true,
            },
          },
        },
      });
      return reply.code(201).send(await toModel3D(created, storage));
    },
  );

  // Work on top of (or next to) existing work: texturing, rigging, a competing texture pack...
  app.post(
    "/models/:id/contributions",
    {
      preHandler: [requireAuth, requireRole("artist", "admin")],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const { id: modelId } = req.params as { id: string };
      const userId = req.auth!.userId;
      const model = await prisma.model.findUnique({ where: { id: modelId } });
      if (!model) throw notFound("Model not found");
      // Open to the whole community once published; before that only the author may add to it.
      if (model.status !== "published" && model.authorId !== userId)
        throw notFound("Model not found");

      const { fields, file, preview } = await readUpload(req, env);
      const parsed = contributionFieldsSchema.parse(fields);
      const parentIds = parseIdList(parsed.parentIds);
      if (parentIds.some((p) => !z.uuid().safeParse(p).success))
        throw badRequest("Invalid parent id");

      // Parents must be of this model and usable: published, or the uploader's own pending work.
      const candidates = await prisma.contribution.findMany({
        where: { modelId, OR: [{ status: "published" }, { authorId: userId }] },
        select: {
          id: true,
          stage: true,
          priceCents: true,
          authorId: true,
          parents: { select: { parentId: true } },
        },
      });
      const graph = buildGraph(
        candidates.map((c) => ({
          id: c.id,
          stage: c.stage,
          priceCents: c.priceCents,
          authorId: c.authorId,
          parentIds: c.parents.map((p) => p.parentId),
        })),
      );
      assertValidParents(graph, parsed.stage as Stage, parentIds);

      const cid = randomUUID();
      const fileKey = `models/${modelId}/${cid}.${file.spec.ext}`;
      await storage.save(fileKey, file.buf, file.spec.mime);
      let previewKey: string | null = null;
      if (preview) {
        previewKey = `previews/${modelId}/${cid}`;
        await storage.save(previewKey, preview.buf, preview.spec.mime);
      }
      const created = await prisma.contribution.create({
        data: {
          id: cid,
          modelId,
          authorId: userId,
          stage: parsed.stage,
          title: parsed.title,
          description: parsed.description ?? null,
          priceCents: parsed.priceCents,
          fileKey,
          fileFormat: file.spec.ext,
          fileSizeBytes: file.buf.length,
          previewKey,
          status: "pending",
          parents: { create: parentIds.map((parentId) => ({ parentId })) },
        },
        include: {
          author: authorSelect,
          parents: { select: { parentId: true } },
        },
      });
      return reply.code(201).send(await toContributionDTO(created, storage, true));
    },
  );

  // An artist's own uploads with their review status and sales.
  app.get(
    "/me/contributions",
    { preHandler: [requireAuth, requireRole("artist", "admin")] },
    async (req, reply) => {
      const rows = await prisma.contribution.findMany({
        where: { authorId: req.auth!.userId },
        include: {
          model: { select: { id: true, name: true } },
          author: authorSelect,
          parents: { select: { parentId: true } },
          _count: {
            select: {
              purchaseItems: { where: { purchase: { status: "paid" } } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 200,
      });
      return reply.send({
        items: await Promise.all(
          rows.map(async (c) => ({
            ...(await toContributionDTO(c, storage, true)),
            modelName: c.model.name,
            sales: c._count.purchaseItems,
          })),
        ),
      });
    },
  );
}
