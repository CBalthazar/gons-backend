import { describe, expect, it } from "vitest";
import {
  assertValidParents,
  buildGraph,
  computeFee,
  computeQuote,
  resolveSelection,
  type GraphNode,
} from "./pricing.js";

const node = (
  id: string,
  stage: GraphNode["stage"],
  priceCents: number,
  parentIds: string[] = [],
  authorId = "a",
): GraphNode => ({ id, stage, priceCents, parentIds, authorId });

// A creates the model (0.50). B (0.25) and C (0.75) each texture it. D rigs C's version (1.00).
const graph = buildGraph([
  node("model", "model", 50, [], "A"),
  node("texB", "texturing", 25, ["model"], "B"),
  node("texC", "texturing", 75, ["model"], "C"),
  node("rigC", "rigging", 100, ["texC"], "D"),
  node("uv", "uv_mapping", 10, ["model"], "E"),
]);
const noFee = { percent: 0, minCents: 0 };

describe("selection", () => {
  it("brings everything the choice is built on", () => {
    expect(resolveSelection(graph, ["rigC"])).toEqual(["model", "texC", "rigC"]);
  });

  it("rejects combining side-by-side alternatives of the same stage", () => {
    expect(() => resolveSelection(graph, ["texB", "texC"])).toThrow(/alternative/);
    expect(() => resolveSelection(graph, ["texB", "rigC"])).toThrow(/alternative/);
  });

  it("combines independent work built on the same base", () => {
    // sorted by pipeline order: model, uv_mapping, texturing
    expect(resolveSelection(graph, ["texB", "uv"])).toEqual(["model", "uv", "texB"]);
  });

  it("allows a stage built on top of a same-stage layer", () => {
    const g = buildGraph([
      node("m", "model", 0),
      node("d1", "detailing", 10, ["m"]),
      node("d2", "detailing", 10, ["d1"]),
    ]);
    expect(resolveSelection(g, ["d2"])).toEqual(["m", "d1", "d2"]);
  });

  it("rejects empty and unknown selections", () => {
    expect(() => resolveSelection(graph, [])).toThrow();
    expect(() => resolveSelection(graph, ["nope"])).toThrow(/not available/);
  });
});

describe("pricing", () => {
  it("charges model + chosen texturing: 0.75 with B, 1.25 with C", () => {
    const withB = computeQuote(graph, resolveSelection(graph, ["texB"]), new Set(), noFee);
    const withC = computeQuote(graph, resolveSelection(graph, ["texC"]), new Set(), noFee);
    expect(withB.subtotalCents).toBe(75);
    expect(withC.subtotalCents).toBe(125);
  });

  it("does not charge twice for what the buyer already owns", () => {
    const q = computeQuote(graph, resolveSelection(graph, ["texC"]), new Set(["model"]), noFee);
    expect(q.subtotalCents).toBe(75);
    expect(q.lines.find((l) => l.contributionId === "model")).toMatchObject({ owned: true, chargedCents: 0 });
  });

  it("free contributions cost nothing and carry no fee", () => {
    const g = buildGraph([node("m", "model", 0)]);
    const q = computeQuote(g, ["m"], new Set(), { percent: 10, minCents: 30 });
    expect(q).toMatchObject({ subtotalCents: 0, platformFeeCents: 0, totalCents: 0 });
  });

  it("puts the platform fee on top, so artists receive exactly what they charged", () => {
    const q = computeQuote(graph, resolveSelection(graph, ["texC"]), new Set(), { percent: 10, minCents: 0 });
    expect(q.subtotalCents).toBe(125);
    expect(q.platformFeeCents).toBe(13); // 12.5 -> 13
    expect(q.totalCents).toBe(138);
    expect(q.lines.map((l) => l.chargedCents)).toEqual([50, 75]);
  });

  it("applies the fee floor on small orders", () => {
    expect(computeFee(75, { percent: 10, minCents: 30 })).toBe(30);
    expect(computeFee(1000, { percent: 10, minCents: 30 })).toBe(100);
  });
});

describe("parents of a new contribution", () => {
  it("a base model has none, other stages need some", () => {
    expect(() => assertValidParents(graph, "model", [])).not.toThrow();
    expect(() => assertValidParents(graph, "model", ["model"])).toThrow();
    expect(() => assertValidParents(graph, "texturing", [])).toThrow();
    expect(() => assertValidParents(graph, "texturing", ["model"])).not.toThrow();
  });
  it("rejects unknown parents and parents that cannot be combined", () => {
    expect(() => assertValidParents(graph, "rigging", ["ghost"])).toThrow();
    expect(() => assertValidParents(graph, "rendering", ["texB", "texC"])).toThrow(/alternative/);
  });
});
