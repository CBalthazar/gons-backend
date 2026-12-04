import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveLocalKey } from "./storage.js";

const root = path.resolve("/srv/uploads");

describe("resolveLocalKey", () => {
  it("maps a normal key inside the root", () => {
    expect(resolveLocalKey(root, "models/a.glb")).toEqual({
      key: "models/a.glb",
      file: path.join(root, "models/a.glb"),
    });
  });

  it("neutralises absolute paths instead of escaping the root", () => {
    expect(resolveLocalKey(root, "/etc/passwd")).toEqual({
      key: "etc/passwd",
      file: path.join(root, "etc/passwd"),
    });
    // an absolute path to a private file must still be seen as a private key
    expect(resolveLocalKey(root, `${root}/models/a.glb`)?.key.startsWith("models/")).toBe(false);
    expect(resolveLocalKey(root, "//models/a.glb")?.key).toBe("models/a.glb");
  });

  it("canonicalises so the private-key check sees the real target", () => {
    expect(resolveLocalKey(root, "previews/../models/a.glb")?.key).toBe("models/a.glb");
    expect(resolveLocalKey(root, "./models/a.glb")?.key).toBe("models/a.glb");
  });

  it.each(["../x", "a/../../x", "..", ".", "", "a\0b", "a\\..\\x"])("rejects %j", (raw) => {
    expect(resolveLocalKey(root, raw)).toBeNull();
  });
});
