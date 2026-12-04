import type {
  Contribution,
  ContributionParent,
  Model,
  User,
} from "@prisma/client";
import { prisma } from "../../common/prisma.js";
import { notFound } from "../../common/errors.js";
import { parseTagsParam, type CatalogQuery } from "./schemas.js";
import type { Storage } from "../storage/storage.js";
import { FORMATS } from "../storage/formats.js";
import { STAGE_ORDER } from "./pricing.js";

export interface Viewer {
  userId: string;
  roles: string[];
}

export const isStaff = (v?: Viewer): boolean =>
  !!v && (v.roles.includes("admin") || v.roles.includes("moderator"));

type Author = Pick<User, "id" | "username" | "avatarUrl">;
type ContributionRow = Contribution & {
  author: Author;
  parents: Pick<ContributionParent, "parentId">[];
};

export interface ContributionDTO {
  id: string;
  modelId: string;
  stage: string;
  title: string;
  description?: string;
  priceCents: number;
  fileFormat: string;
  /** How the frontend should display it: interactive 3D, image, or download only. */
  viewer: "three" | "image" | "none";
  fileSizeBytes?: number;
  previewUrl?: string;
  status: string;
  parentIds: string[];
  author: { id: string; username: string; avatarUrl?: string };
  createdAt: string;
  /** Present when the request is authenticated: the viewer can already view/download this file. */
  owned?: boolean;
}

export interface Model3D {
  id: string;
  name: string;
  description?: string;
  previewUrl?: string;
  /** Format of the base model. */
  fileFormat: string;
  fileSizeBytes?: number;
  /** Price of the base model: the "from" price. Options on top are priced individually. */
  priceCents: number;
  currency: string;
  license: string;
  tags: string[];
  author: { id: string; username: string; avatarUrl?: string };
  createdAt: string;
  updatedAt: string;
  contributionCount: number;
  /** Detail view only: the full version graph (all layers and alternatives). */
  contributions?: ContributionDTO[];
}

type ModelWithAuthor = Model & { author: Author };
type ModelWithBase = ModelWithAuthor & {
  contributions?: Pick<
    Contribution,
    "id" | "stage" | "fileFormat" | "fileSizeBytes" | "status"
  >[];
};

const authorDto = (a: Author) => ({
  id: a.id,
  username: a.username,
  avatarUrl: a.avatarUrl ?? "",
});

export async function toContributionDTO(
  c: ContributionRow,
  storage: Storage,
  owned?: boolean,
): Promise<ContributionDTO> {
  return {
    id: c.id,
    modelId: c.modelId,
    stage: c.stage,
    title: c.title,
    description: c.description ?? "",
    priceCents: c.priceCents,
    fileFormat: c.fileFormat,
    viewer: FORMATS[c.fileFormat]?.viewer ?? "none",
    fileSizeBytes: c.fileSizeBytes ?? 0,
    // Never the file itself: only the preview image is public.
    previewUrl: c.previewKey ? await storage.assetUrl(c.previewKey) : "",
    status: c.status,
    parentIds: c.parents.map((p) => p.parentId),
    author: authorDto(c.author),
    createdAt: c.createdAt.toISOString(),
    ...(owned === undefined ? {} : { owned }),
  };
}

export async function toModel3D(
  m: ModelWithBase,
  storage: Storage,
  contributions?: ContributionDTO[],
): Promise<Model3D> {
  const previewUrl = m.previewKey
    ? await storage.assetUrl(m.previewKey)
    : undefined;
  const published = (m.contributions ?? []).filter(
    (c) => c.status === "published",
  );
  const base =
    published.find((c) => c.stage === "model") ?? m.contributions?.[0];
  return {
    id: m.id,
    name: m.name,
    description: m.description ?? "",
    previewUrl: previewUrl ?? "",
    fileFormat: base?.fileFormat ?? "",
    fileSizeBytes: base?.fileSizeBytes ?? 0,
    priceCents: m.priceCents,
    currency: m.currency,
    license: m.license,
    tags: m.tags,
    author: authorDto(m.author),
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
    contributionCount: published.length,
    ...(contributions ? { contributions } : {}),
  };
}

const orderByFor = (sort: CatalogQuery["sort"]) => {
  switch (sort) {
    case "newest":
      return [{ createdAt: "desc" as const }];
    case "price-asc":
      return [{ priceCents: "asc" as const }];
    case "price-desc":
      return [{ priceCents: "desc" as const }];
    case "trending":
    default:
      return [
        { downloadCount: "desc" as const },
        { createdAt: "desc" as const },
      ];
  }
};

const authorSelect = { select: { id: true, username: true, avatarUrl: true } };

export async function listModels(query: CatalogQuery, storage: Storage) {
  const tags = parseTagsParam(query.tags as string | string[] | undefined);
  const search = query.search?.trim();
  const where = {
    status: "published" as const,
    ...(tags.length ? { tags: { hasSome: tags } } : {}),
    ...(search
      ? {
          OR: [
            { name: { contains: search, mode: "insensitive" as const } },
            { description: { contains: search, mode: "insensitive" as const } },
            { tags: { hasSome: [search.toLowerCase()] } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.model.count({ where }),
    prisma.model.findMany({
      where,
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
      orderBy: orderByFor(query.sort),
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);
  return {
    items: await Promise.all(rows.map((m) => toModel3D(m, storage))),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/** Contributions the viewer is allowed to see in the graph: published ones, plus their own, plus all for staff. */
export function visibleContributionWhere(modelId: string, viewer?: Viewer) {
  if (isStaff(viewer)) return { modelId };
  return {
    modelId,
    OR: [
      { status: "published" as const },
      ...(viewer ? [{ authorId: viewer.userId }] : []),
    ],
  };
}

export async function getModel(
  id: string,
  storage: Storage,
  viewer?: Viewer,
) {
  const m = await prisma.model.findUnique({
    where: { id },
    include: {
      author: authorSelect,
      contributions: {
        where: visibleContributionWhere(id, viewer),
        include: { author: authorSelect, parents: { select: { parentId: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!m) throw notFound("Model not found");
  const canSeeNonPublished =
    viewer && (viewer.userId === m.authorId || isStaff(viewer));
  if (m.status !== "published" && !canSeeNonPublished)
    throw notFound("Model not found");

  const owned = viewer
    ? await ownedContributionIds(
        viewer,
        m.contributions.map((c) => c.id),
      )
    : undefined;
  const dtos = await Promise.all(
    m.contributions
      .sort(
        (a, b) =>
          STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage) ||
          a.createdAt.getTime() - b.createdAt.getTime(),
      )
      .map((c) => toContributionDTO(c, storage, owned?.has(c.id))),
  );
  return toModel3D(m, storage, dtos);
}

/**
 * Whether the viewer may fetch this file: its author, staff, anyone for a free contribution,
 * or a buyer whose paid order contains it.
 */
export async function canAccessFile(
  c: Pick<Contribution, "id" | "authorId" | "priceCents">,
  viewer: Viewer,
): Promise<boolean> {
  if (c.authorId === viewer.userId) return true;
  if (isStaff(viewer)) return true;
  if (c.priceCents === 0) return true;
  const item = await prisma.purchaseItem.findFirst({
    where: {
      contributionId: c.id,
      purchase: { userId: viewer.userId, status: "paid" },
    },
    select: { id: true },
  });
  return item !== null;
}

/** Subset of `ids` the viewer can already view/download (batch version of `canAccessFile`). */
export async function ownedContributionIds(
  viewer: Viewer,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const [rows, bought] = await Promise.all([
    prisma.contribution.findMany({
      where: { id: { in: ids } },
      select: { id: true, authorId: true, priceCents: true },
    }),
    prisma.purchaseItem.findMany({
      where: {
        contributionId: { in: ids },
        purchase: { userId: viewer.userId, status: "paid" },
      },
      select: { contributionId: true },
    }),
  ]);
  const boughtIds = new Set(bought.map((b) => b.contributionId));
  const staff = isStaff(viewer);
  return new Set(
    rows
      .filter(
        (c) =>
          staff ||
          c.authorId === viewer.userId ||
          c.priceCents === 0 ||
          boughtIds.has(c.id),
      )
      .map((c) => c.id),
  );
}
