import { createHmac } from "node:crypto";

/**
 * Short code identifying one delivery of a file (opaque, derived from the download log id).
 * It is embedded in the delivered file so that a leaked copy can be traced back to the order
 * (look the code up in DownloadLog.fingerprint). It does not stop copying; it deters it.
 */
export const makeFingerprint = (secret: string, deliveryId: string): string =>
  createHmac("sha256", secret).update(`fp:${deliveryId}`).digest("base64url").slice(0, 16);

const JSON_CHUNK = 0x4e4f534a; // "JSON"

function withGltfExtras(json: Record<string, unknown>, fp: string): Record<string, unknown> {
  const asset = (json.asset ?? {}) as Record<string, unknown>;
  const extras = (asset.extras ?? {}) as Record<string, unknown>;
  return { ...json, asset: { ...asset, extras: { ...extras, gonsLicense: fp } } };
}

function fingerprintGlb(buf: Buffer, fp: string): Buffer {
  if (buf.length < 20) return buf;
  const chunkLen = buf.readUInt32LE(12);
  if (buf.readUInt32LE(16) !== JSON_CHUNK || 20 + chunkLen > buf.length) return buf;
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(buf.subarray(20, 20 + chunkLen).toString("utf8"));
  } catch {
    return buf;
  }
  let body = Buffer.from(JSON.stringify(withGltfExtras(json, fp)), "utf8");
  const pad = (4 - (body.length % 4)) % 4;
  body = Buffer.concat([body, Buffer.alloc(pad, 0x20)]);
  const rest = buf.subarray(20 + chunkLen);
  const header = Buffer.alloc(20);
  buf.copy(header, 0, 0, 12);
  header.writeUInt32LE(12 + 8 + body.length + rest.length, 8);
  header.writeUInt32LE(body.length, 12);
  header.writeUInt32LE(JSON_CHUNK, 16);
  return Buffer.concat([header, body, rest]);
}

/** Returns the file with the fingerprint embedded when the format has room for metadata; else unchanged. */
export function applyFingerprint(format: string, buf: Buffer, fp: string): Buffer {
  switch (format) {
    case "glb":
      return fingerprintGlb(buf, fp);
    case "gltf": {
      try {
        const json = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
        return Buffer.from(JSON.stringify(withGltfExtras(json, fp)), "utf8");
      } catch {
        return buf;
      }
    }
    case "obj":
      return Buffer.concat([Buffer.from(`# GONS licensed copy ${fp}\n`), buf]);
    case "ply": {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return buf;
      return Buffer.concat([
        buf.subarray(0, nl + 1),
        Buffer.from(`comment GONS licensed copy ${fp}\n`),
        buf.subarray(nl + 1),
      ]);
    }
    default:
      return buf;
  }
}

/** Extracts the fingerprint from a delivered glb/gltf (used by tests and for leak investigations). */
export function readGlbFingerprint(buf: Buffer): string | undefined {
  if (buf.length < 20) return undefined;
  const len = buf.readUInt32LE(12);
  try {
    const json = JSON.parse(buf.subarray(20, 20 + len).toString("utf8"));
    return json?.asset?.extras?.gonsLicense;
  } catch {
    return undefined;
  }
}
