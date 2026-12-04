import { afterEach, describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

const base = () => {
  process.env.DATABASE_URL = "postgresql://x";
  process.env.JWT_SECRET = "j".repeat(40);
  delete process.env.S3_FORCE_PATH_STYLE;
};

describe("S3_FORCE_PATH_STYLE", () => {
  it("defaults to true", () => {
    base();
    expect(loadEnv().S3_FORCE_PATH_STYLE).toBe(true);
  });
  it.each([
    ["true", true],
    ["1", true],
    ["false", false],
    ["0", false],
  ])("parses %j as %s", (raw, expected) => {
    base();
    process.env.S3_FORCE_PATH_STYLE = raw;
    expect(loadEnv().S3_FORCE_PATH_STYLE).toBe(expected);
  });
  it("rejects garbage instead of guessing", () => {
    base();
    process.env.S3_FORCE_PATH_STYLE = "maybe";
    expect(() => loadEnv()).toThrow();
  });
});
