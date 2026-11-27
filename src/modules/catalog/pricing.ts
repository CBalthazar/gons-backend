import { badRequest } from "../../common/errors.js";

/** Production pipeline order, used to sort and display layers. */
export const STAGE_ORDER = [
  "model",
  "detailing",
  "retopology",
  "uv_mapping",
  "unwrapping",
  "texturing",
  "rigging",
  "animation",
  "lighting",
  "rendering",
  "other",
] as const;

export type Stage = (typeof STAGE_ORDER)[number];

/** Stages where two alternatives are mutually exclusive in one order (see `resolveSelection`). */
const isExclusiveStage = (s: Stage): boolean => s !== "other";

export interface GraphNode {
  id: string;
  stage: Stage;
  priceCents: number;
  authorId: string;
  parentIds: string[];
}

export type Graph = Map<string, GraphNode>;

export const buildGraph = (nodes: GraphNode[]): Graph =>
  new Map(nodes.map((n) => [n.id, n]));

/** `id` plus everything it is built on, transitively. Throws if a parent is missing from the graph. */
export function closure(graph: Graph, id: string): Set<string> {
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    const node = graph.get(cur);
    if (!node)
      throw badRequest("A selected option is not available (or its base is not published)");
    seen.add(cur);
    stack.push(...node.parentIds);
  }
  return seen;
}

/**
 * Turns the buyer's chosen contributions into the full set to deliver.
 *
 * - Everything a choice is built on comes with it (texturing needs the model it was made for).
 * - Two side-by-side alternatives of the same stage (B's and C's texturing of the same model)
 *   cannot be combined, unless one is built on the other (a detailing pass on top of a detailing pass).
 *
 * Returns ids sorted by pipeline stage.
 */
export function resolveSelection(graph: Graph, targetIds: string[]): string[] {
  if (targetIds.length === 0) throw badRequest("Select at least one option");
  const selected = new Set<string>();
  const ancestors = new Map<string, Set<string>>();
  for (const t of targetIds) {
    for (const id of closure(graph, t)) {
      selected.add(id);
    }
  }
  for (const id of selected) ancestors.set(id, closure(graph, id));

  const ids = [...selected];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = graph.get(ids[i]!)!;
      const b = graph.get(ids[j]!)!;
      if (a.stage !== b.stage || !isExclusiveStage(a.stage)) continue;
      const related =
        ancestors.get(a.id)!.has(b.id) || ancestors.get(b.id)!.has(a.id);
      if (!related)
        throw badRequest(
          `Two alternative "${a.stage}" options cannot be combined; pick one`,
        );
    }
  }
  return ids.sort(
    (x, y) =>
      STAGE_ORDER.indexOf(graph.get(x)!.stage) -
        STAGE_ORDER.indexOf(graph.get(y)!.stage) || x.localeCompare(y),
  );
}

export interface FeeConfig {
  /** Percentage of the subtotal charged on top, e.g. 10 for 10%. */
  percent: number;
  /** Floor of the fee for any paid order; covers the payment processor's fixed cost. */
  minCents: number;
}

/** Platform fee on top of what artists charged. Free orders carry no fee. */
export function computeFee(subtotalCents: number, cfg: FeeConfig): number {
  if (subtotalCents <= 0) return 0;
  return Math.max(cfg.minCents, Math.round((subtotalCents * cfg.percent) / 100));
}

export interface QuoteLine {
  contributionId: string;
  priceCents: number;
  authorId: string;
  /** Already purchased (or free/authored): not charged again. */
  owned: boolean;
  /** What the buyer pays for this line. */
  chargedCents: number;
}

export interface Quote {
  lines: QuoteLine[];
  /** Sum of the prices artists charged for the lines still to pay. */
  subtotalCents: number;
  platformFeeCents: number;
  totalCents: number;
}

/**
 * Prices a resolved selection. Lines the buyer already owns are free, so upgrading
 * an owned base with a new texturing only costs the texturing (+ fee).
 */
export function computeQuote(
  graph: Graph,
  selectedIds: string[],
  ownedIds: Set<string>,
  fee: FeeConfig,
): Quote {
  const lines = selectedIds.map((id) => {
    const n = graph.get(id)!;
    const owned = ownedIds.has(id) || n.priceCents === 0;
    return {
      contributionId: id,
      priceCents: n.priceCents,
      authorId: n.authorId,
      owned,
      chargedCents: owned ? 0 : n.priceCents,
    };
  });
  const subtotalCents = lines.reduce((s, l) => s + l.chargedCents, 0);
  const platformFeeCents = computeFee(subtotalCents, fee);
  return {
    lines,
    subtotalCents,
    platformFeeCents,
    totalCents: subtotalCents + platformFeeCents,
  };
}

/** Whether `parentIds` is a legal parent set for a new contribution of `stage` on this graph. */
export function assertValidParents(
  graph: Graph,
  stage: Stage,
  parentIds: string[],
): void {
  if (stage === "model") {
    if (parentIds.length > 0)
      throw badRequest("A base model has no parent; pick another stage to build on existing work");
    return;
  }
  if (parentIds.length === 0)
    throw badRequest("Choose the existing work this builds on");
  for (const p of parentIds) {
    if (!graph.has(p)) throw badRequest("Parent contribution not found");
  }
  // Parents must not be alternatives of each other at the same stage: they would be uncombinable.
  resolveSelection(graph, parentIds);
}
