import { badRequest, HttpError } from "../../common/errors.js";

/**
 * Registry of the file formats the platform accepts.
 *
 * `viewer` tells the frontend how to display a file:
 *  - "three": parsed client-side with a three.js loader (interactive 3D view)
 *  - "image": shown in an <img>
 *  - "none":  download-only (source/archive files such as .blend or .zip)
 *
 * Content is checked by magic bytes / structure, never by the client-declared MIME type or by
 * the extension alone.
 */
export interface FormatSpec {
  ext: string;
  mime: string;
  viewer: "three" | "image" | "none";
  /** Throws if the buffer is not a plausible file of this format. */
  validate(buf: Buffer): void;
}

const fail = (m: string): never => {
  throw new HttpError(400, m);
};

const startsWith = (buf: Buffer, bytes: number[], offset = 0): boolean =>
  buf.length >= offset + bytes.length &&
  bytes.every((b, i) => buf[offset + i] === b);

const ascii = (buf: Buffer, start: number, end: number): string =>
  buf.subarray(start, Math.min(end, buf.length)).toString("latin1");

/** True if the first `n` bytes contain no NUL / control bytes typical of binary data. */
const looksLikeText = (buf: Buffer, n = 4096): boolean => {
  const head = buf.subarray(0, Math.min(n, buf.length));
  for (const b of head) {
    if (b === 0) return false;
    if (b < 9 || (b > 13 && b < 32)) return false;
  }
  return true;
};

const isZip = (buf: Buffer): boolean => startsWith(buf, [0x50, 0x4b, 0x03, 0x04]);

export const GLB_MAGIC = Buffer.from("glTF", "latin1");

function validateGltfJson(buf: Buffer): void {
  let json: {
    asset?: { version?: unknown };
    buffers?: { uri?: string }[];
    images?: { uri?: string }[];
  };
  try {
    json = JSON.parse(buf.toString("utf8"));
  } catch {
    return fail("Invalid .gltf file (not JSON)");
  }
  if (!json || typeof json.asset?.version !== "string")
    fail("Invalid .gltf file (missing asset.version)");
  // The platform stores single files: external resources would break rendering and could point anywhere.
  const external = [...(json.buffers ?? []), ...(json.images ?? [])].some(
    (r) => typeof r.uri === "string" && !r.uri.startsWith("data:"),
  );
  if (external)
    fail(
      "This .gltf references external files. Embed them (base64) or export as .glb.",
    );
}

function validateStl(buf: Buffer): void {
  if (buf.length < 15) fail("Invalid .stl file (too small)");
  // Binary STL: 80 byte header, uint32 triangle count, 50 bytes per triangle.
  if (buf.length >= 84) {
    const tri = buf.readUInt32LE(80);
    if (buf.length === 84 + tri * 50) return;
  }
  if (ascii(buf, 0, 5).toLowerCase() === "solid" && looksLikeText(buf)) return;
  fail("Invalid .stl file");
}

export const FORMATS: Record<string, FormatSpec> = {
  glb: {
    ext: "glb",
    mime: "model/gltf-binary",
    viewer: "three",
    validate(buf) {
      if (buf.length < 12 || !buf.subarray(0, 4).equals(GLB_MAGIC))
        fail("Invalid .glb file (bad magic)");
    },
  },
  gltf: {
    ext: "gltf",
    mime: "model/gltf+json",
    viewer: "three",
    validate: validateGltfJson,
  },
  obj: {
    ext: "obj",
    mime: "model/obj",
    viewer: "three",
    validate(buf) {
      if (!looksLikeText(buf)) fail("Invalid .obj file (binary content)");
      if (!/^\s*(#|mtllib|o |g |v |vn |vt |usemtl|s )/m.test(ascii(buf, 0, 4096)))
        fail("Invalid .obj file");
    },
  },
  fbx: {
    ext: "fbx",
    mime: "application/octet-stream",
    viewer: "three",
    validate(buf) {
      const bin = ascii(buf, 0, 20) === "Kaydara FBX Binary  ";
      const txt = ascii(buf, 0, 64).includes("FBX");
      if (!bin && !txt) fail("Invalid .fbx file");
    },
  },
  stl: { ext: "stl", mime: "model/stl", viewer: "three", validate: validateStl },
  ply: {
    ext: "ply",
    mime: "application/x-ply",
    viewer: "three",
    validate(buf) {
      if (ascii(buf, 0, 3) !== "ply") fail("Invalid .ply file");
    },
  },
  dae: {
    ext: "dae",
    mime: "model/vnd.collada+xml",
    viewer: "three",
    validate(buf) {
      if (!ascii(buf, 0, 2048).includes("<COLLADA")) fail("Invalid .dae file");
    },
  },
  "3mf": {
    ext: "3mf",
    mime: "model/3mf",
    viewer: "three",
    validate(buf) {
      if (!isZip(buf)) fail("Invalid .3mf file (not a zip package)");
    },
  },
  blend: {
    ext: "blend",
    mime: "application/x-blender",
    viewer: "none",
    validate(buf) {
      const plain = ascii(buf, 0, 7) === "BLENDER";
      const gzip = startsWith(buf, [0x1f, 0x8b]);
      const zstd = startsWith(buf, [0x28, 0xb5, 0x2f, 0xfd]);
      if (!plain && !gzip && !zstd) fail("Invalid .blend file");
    },
  },
  zip: {
    ext: "zip",
    mime: "application/zip",
    viewer: "none",
    validate(buf) {
      if (!isZip(buf)) fail("Invalid .zip archive");
    },
  },
  png: {
    ext: "png",
    mime: "image/png",
    viewer: "image",
    validate(buf) {
      if (!startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        fail("Invalid .png file");
    },
  },
  jpg: {
    ext: "jpg",
    mime: "image/jpeg",
    viewer: "image",
    validate(buf) {
      if (!startsWith(buf, [0xff, 0xd8, 0xff])) fail("Invalid .jpg file");
    },
  },
  webp: {
    ext: "webp",
    mime: "image/webp",
    viewer: "image",
    validate(buf) {
      if (ascii(buf, 0, 4) !== "RIFF" || ascii(buf, 8, 12) !== "WEBP")
        fail("Invalid .webp file");
    },
  },
};

export const FORMAT_ALIASES: Record<string, string> = { jpeg: "jpg" };

export const SUPPORTED_EXTENSIONS = Object.keys(FORMATS);

/** Extension of an uploaded filename mapped to a known format key, or undefined. */
export function formatFromFilename(filename: string): string | undefined {
  const m = /\.([A-Za-z0-9]+)$/.exec(filename);
  if (!m) return undefined;
  const ext = m[1]!.toLowerCase();
  const key = FORMAT_ALIASES[ext] ?? ext;
  return key in FORMATS ? key : undefined;
}

/** Validates an uploaded asset and returns its format. Throws 400/413 with a user-facing message. */
export function assertValidAsset(
  filename: string,
  buf: Buffer,
  maxBytes: number,
): FormatSpec {
  const key = formatFromFilename(filename);
  if (!key)
    throw badRequest(
      `Unsupported file type. Accepted: ${SUPPORTED_EXTENSIONS.join(", ")}`,
    );
  if (buf.length === 0) throw badRequest("File is empty");
  if (buf.length > maxBytes)
    throw new HttpError(413, `File too large (${buf.length} > ${maxBytes})`);
  const spec = FORMATS[key]!;
  spec.validate(buf);
  return spec;
}

/** Preview images (thumbnails) must be real png/jpg/webp. */
export function assertValidPreview(
  filename: string,
  buf: Buffer,
  maxBytes: number,
): FormatSpec {
  const spec = assertValidAsset(filename, buf, maxBytes);
  if (spec.viewer !== "image")
    throw badRequest("Preview must be png, jpg or webp");
  return spec;
}
