import { describe, expect, it } from "vitest";
import { assertValidAsset, assertValidPreview, formatFromFilename } from "./formats.js";
import { applyFingerprint, makeFingerprint, readGlbFingerprint } from "../downloads/fingerprint.js";

const MAX = 1_000_000;

/** Minimal valid GLB: header + JSON chunk (+ a tiny BIN chunk). */
function glb(json: object = { asset: { version: "2.0" } }): Buffer {
  let body = Buffer.from(JSON.stringify(json));
  body = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)]);
  const bin = Buffer.from([1, 2, 3, 4]);
  const total = 12 + 8 + body.length + 8 + bin.length;
  const b = Buffer.alloc(total);
  b.write("glTF", 0);
  b.writeUInt32LE(2, 4);
  b.writeUInt32LE(total, 8);
  b.writeUInt32LE(body.length, 12);
  b.writeUInt32LE(0x4e4f534a, 16);
  body.copy(b, 20);
  const o = 20 + body.length;
  b.writeUInt32LE(bin.length, o);
  b.writeUInt32LE(0x004e4942, o + 4);
  bin.copy(b, o + 8);
  return b;
}

const ok = (name: string, buf: Buffer) => expect(() => assertValidAsset(name, buf, MAX)).not.toThrow();
const bad = (name: string, buf: Buffer, msg?: RegExp) =>
  expect(() => assertValidAsset(name, buf, MAX)).toThrow(msg);

describe("accepted formats", () => {
  it("accepts well-formed files of every 3D format", () => {
    ok("a.glb", glb());
    ok("a.gltf", Buffer.from(JSON.stringify({ asset: { version: "2.0" } })));
    ok("a.obj", Buffer.from("# cube\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"));
    ok("a.fbx", Buffer.concat([Buffer.from("Kaydara FBX Binary  \0"), Buffer.alloc(40)]));
    ok("a.ply", Buffer.from("ply\nformat ascii 1.0\nend_header\n"));
    ok("a.dae", Buffer.from('<?xml version="1.0"?><COLLADA xmlns="x"></COLLADA>'));
    ok("a.3mf", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]));
    ok("a.stl", Buffer.from("solid cube\nendsolid cube\n"));
    const binStl = Buffer.alloc(84 + 50);
    binStl.writeUInt32LE(1, 80);
    ok("a.stl", binStl);
  });

  it("accepts download-only sources and images", () => {
    ok("a.blend", Buffer.from("BLENDER-v300REND"));
    ok("a.zip", Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2]));
    ok("a.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]));
    ok("a.JPEG", Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  });

  it("rejects content that does not match the extension", () => {
    bad("a.glb", Buffer.from("not a glb at all, really not"), /glb/);
    bad("a.png", glb(), /png/);
    bad("a.obj", Buffer.from([0, 1, 2, 3, 0, 0]), /obj/);
    bad("a.stl", Buffer.alloc(100, 1), /stl/);
    bad("a.blend", glb(), /blend/);
  });

  it("rejects unknown extensions, empty and oversized files", () => {
    bad("a.exe", Buffer.from("MZ"), /Unsupported/);
    bad("noext", glb(), /Unsupported/);
    bad("a.glb", Buffer.alloc(0), /empty/);
    expect(() => assertValidAsset("a.glb", glb(), 10)).toThrow(/too large/);
  });

  it("rejects a .gltf that pulls in external files", () => {
    bad(
      "a.gltf",
      Buffer.from(JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "http://evil/x.bin" }] })),
      /external/,
    );
    ok(
      "a.gltf",
      Buffer.from(JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "data:application/octet-stream;base64,AA==" }] })),
    );
  });

  it("only accepts real images as previews", () => {
    expect(() => assertValidPreview("p.glb", glb(), MAX)).toThrow(/Preview/);
    expect(() => assertValidPreview("p.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), MAX)).not.toThrow();
  });

  it("maps filenames to formats", () => {
    expect(formatFromFilename("My Model.FBX")).toBe("fbx");
    expect(formatFromFilename("x.jpeg")).toBe("jpg");
    expect(formatFromFilename("x.tar.gz")).toBeUndefined();
  });
});

describe("delivery fingerprint", () => {
  const fp = makeFingerprint("s".repeat(32), "delivery-1");

  it("is stable per delivery and differs between deliveries", () => {
    expect(fp).toBe(makeFingerprint("s".repeat(32), "delivery-1"));
    expect(fp).not.toBe(makeFingerprint("s".repeat(32), "delivery-2"));
    expect(fp).toHaveLength(16);
  });

  it("embeds into a GLB and leaves it a valid GLB with the binary chunk intact", () => {
    const src = glb({ asset: { version: "2.0", generator: "x" }, scenes: [] });
    const out = applyFingerprint("glb", src, fp);
    expect(readGlbFingerprint(out)).toBe(fp);
    expect(out.readUInt32LE(8)).toBe(out.length); // header length updated
    expect(out.length % 4).toBe(0);
    expect(out.subarray(out.length - 4)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(() => assertValidAsset("a.glb", out, MAX)).not.toThrow();
    expect(JSON.parse(out.subarray(20, 20 + out.readUInt32LE(12)).toString()).asset.generator).toBe("x");
  });

  it("embeds into gltf, obj and ply, and leaves other formats untouched", () => {
    const gltf = applyFingerprint("gltf", Buffer.from('{"asset":{"version":"2.0"}}'), fp);
    expect(JSON.parse(gltf.toString()).asset.extras.gonsLicense).toBe(fp);
    expect(applyFingerprint("obj", Buffer.from("v 0 0 0\n"), fp).toString()).toContain(fp);
    const ply = applyFingerprint("ply", Buffer.from("ply\nformat ascii 1.0\nend_header\n"), fp).toString();
    expect(ply.startsWith("ply\ncomment GONS")).toBe(true);
    const fbx = Buffer.from("Kaydara FBX Binary  \0xx");
    expect(applyFingerprint("fbx", fbx, fp)).toBe(fbx);
  });

  it("returns a corrupt GLB unchanged instead of throwing", () => {
    const broken = Buffer.from("glTF\x02\0\0\0\x14\0\0\0garbage-garbage");
    expect(applyFingerprint("glb", broken, fp)).toBe(broken);
  });
});
