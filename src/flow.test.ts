import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readGlbFingerprint } from "./modules/downloads/fingerprint.js";

/**
 * End-to-end flow on a real Postgres: upload -> review -> build on top -> quote -> pay -> download.
 *
 * Runs only when TEST_DATABASE_URL points at a database that has the migrations applied. It is a
 * dedicated variable on purpose: this suite writes data, so it must never fall back to the dev DB.
 *   TEST_DATABASE_URL=postgresql://gons:gons@localhost:5432/gons_test npx prisma migrate deploy
 */
const TEST_DB = process.env.TEST_DATABASE_URL;
const suite = TEST_DB ? describe : describe.skip;

function glb(extra = ""): Buffer {
  let body = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, extra }));
  body = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)]);
  const total = 20 + body.length;
  const b = Buffer.alloc(total);
  b.write("glTF", 0);
  b.writeUInt32LE(2, 4);
  b.writeUInt32LE(total, 8);
  b.writeUInt32LE(body.length, 12);
  b.writeUInt32LE(0x4e4f534a, 16);
  body.copy(b, 20);
  return b;
}

function multipart(
  fields: Record<string, string>,
  files: { name: string; filename: string; data: Buffer }[],
) {
  const boundary = `----t${randomUUID()}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields))
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files)
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      f.data,
      Buffer.from("\r\n"),
    );
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

suite("collaborative asset flow (real database)", () => {
  let app: FastifyInstance;
  let prisma: typeof import("./common/prisma.js").prisma;
  const uploadDir = mkdtempSync(path.join(tmpdir(), "gons-flow-"));
  const run = randomUUID().slice(0, 8);
  const users: Record<string, { id: string; token: string }> = {};
  const api = "/api/v1";

  const call = (
    token: string | undefined,
    method: "GET" | "POST",
    url: string,
    body?: unknown,
  ) =>
    app.inject({
      method,
      url: `${api}${url}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(body === undefined ? {} : { payload: body as object }),
    });

  const upload = (token: string, url: string, mp: ReturnType<typeof multipart>) =>
    app.inject({
      method: "POST",
      url: `${api}${url}`,
      headers: { authorization: `Bearer ${token}`, ...mp.headers },
      payload: mp.payload,
    });

  async function signup(name: string, roles: string[]) {
    const res = await app.inject({
      method: "POST",
      url: `${api}/auth/register`,
      payload: { email: `${name}-${run}@t.test`, username: `${name}${run}`, password: "Passw0rdOK" },
    });
    expect(res.statusCode).toBe(201);
    const { user, accessToken } = res.json();
    await prisma.user.update({ where: { id: user.id }, data: { roles: { set: roles as never } } });
    users[name] = { id: user.id, token: accessToken };
  }

  let modelId: string;
  let texB: string;
  let texC: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB!;
    process.env.JWT_SECRET = "t".repeat(40);
    process.env.NODE_ENV = "test";
    process.env.STORAGE_DRIVER = "local";
    process.env.UPLOAD_DIR = uploadDir;
    process.env.PAYMENT_DRIVER = "mock";
    process.env.PLATFORM_FEE_PERCENT = "10";
    process.env.PLATFORM_FEE_MIN_CENTS = "30";
    prisma = (await import("./common/prisma.js")).prisma;
    const { buildApp } = await import("./app.js");
    app = await buildApp();
    await signup("alice", ["buyer", "artist"]);
    await signup("bob", ["buyer", "artist"]);
    await signup("carol", ["buyer", "artist"]);
    await signup("mod", ["buyer", "moderator"]);
    await signup("buyer", ["buyer"]);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    rmSync(uploadDir, { recursive: true, force: true });
  });

  it("only artists can upload, and files are validated by content", async () => {
    const asBuyer = await upload(
      users.buyer!.token,
      "/models",
      multipart({ name: "Nope" }, [{ name: "file", filename: "a.glb", data: glb() }]),
    );
    expect(asBuyer.statusCode).toBe(403);

    const fake = await upload(
      users.alice!.token,
      "/models",
      multipart({ name: "Fake" }, [{ name: "file", filename: "a.glb", data: Buffer.from("MZ not a glb") }]),
    );
    expect(fake.statusCode).toBe(400);
    const exe = await upload(
      users.alice!.token,
      "/models",
      multipart({ name: "Exe" }, [{ name: "file", filename: "a.exe", data: glb() }]),
    );
    expect(exe.statusCode).toBe(400);
  });

  it("alice publishes a base model (0.50 EUR) after review", async () => {
    const res = await upload(
      users.alice!.token,
      "/models",
      multipart({ name: "Fox", priceCents: "50", license: "commercial" }, [
        { name: "file", filename: "fox.glb", data: glb("base") },
      ]),
    );
    expect(res.statusCode).toBe(201);
    modelId = res.json().id;

    // Not visible to the public until approved.
    expect((await call(undefined, "GET", `/models/${modelId}`)).statusCode).toBe(404);
    // Only staff can approve.
    expect((await call(users.alice!.token, "POST", `/moderation/${modelId}/approve`)).statusCode).toBe(403);
    expect((await call(users.mod!.token, "POST", `/moderation/${modelId}/approve`, {})).statusCode).toBe(200);
    const detail = await call(undefined, "GET", `/models/${modelId}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().contributions).toHaveLength(1);
    // The public view never contains file locations.
    expect(JSON.stringify(detail.json())).not.toMatch(/fileKey|models\//);
  });

  it("bob and carol build competing textures on top of it; reviewers approve them", async () => {
    const [b, c] = await Promise.all([
      upload(users.bob!.token, `/models/${modelId}/contributions`, multipart(
        { stage: "texturing", title: "Autumn", priceCents: "25", parentIds: JSON.stringify([modelId]) },
        [{ name: "file", filename: "b.glb", data: glb("b") }],
      )),
      upload(users.carol!.token, `/models/${modelId}/contributions`, multipart(
        { stage: "texturing", title: "Hand-painted", priceCents: "75", parentIds: modelId },
        [{ name: "file", filename: "c.glb", data: glb("c") }],
      )),
    ]);
    expect(b.statusCode).toBe(201);
    expect(c.statusCode).toBe(201);
    texB = b.json().id;
    texC = c.json().id;

    // Pending work cannot be bought or seen publicly.
    const pending = await call(users.buyer!.token, "POST", `/models/${modelId}/quote`, { contributionIds: [texB] });
    expect(pending.statusCode).toBe(400);
    expect((await call(undefined, "GET", `/models/${modelId}`)).json().contributions).toHaveLength(1);

    for (const id of [texB, texC])
      expect((await call(users.mod!.token, "POST", `/moderation/contributions/${id}/approve`, {})).statusCode).toBe(200);
    expect((await call(undefined, "GET", `/models/${modelId}`)).json().contributions).toHaveLength(3);
  });

  it("rejects a layer without a parent and one built on a foreign model", async () => {
    const orphan = await upload(users.bob!.token, `/models/${modelId}/contributions`, multipart(
      { stage: "rigging", title: "Rig", priceCents: "10" },
      [{ name: "file", filename: "r.glb", data: glb() }],
    ));
    expect(orphan.statusCode).toBe(400);
    const foreign = await upload(users.bob!.token, `/models/${modelId}/contributions`, multipart(
      { stage: "rigging", title: "Rig", priceCents: "10", parentIds: randomUUID() },
      [{ name: "file", filename: "r.glb", data: glb() }],
    ));
    expect(foreign.statusCode).toBe(400);
  });

  it("prices the buyer's choice: 0.75 with B's texture, 1.25 with C's, plus the platform fee (10%, floor 0.30)", async () => {
    const q = async (ids: string[]) =>
      call(users.buyer!.token, "POST", `/models/${modelId}/quote`, { contributionIds: ids });
    const withB = (await q([texB])).json();
    expect(withB).toMatchObject({ subtotalCents: 75, platformFeeCents: 30, totalCents: 105 });
    const withC = (await q([texC])).json();
    expect(withC).toMatchObject({ subtotalCents: 125, platformFeeCents: 30, totalCents: 155 });
    expect((await q([texB, texC])).statusCode).toBe(400);
    expect((await call(undefined, "POST", `/models/${modelId}/quote`, { contributionIds: [texB] })).statusCode).toBe(401);
  });

  it("denies files before purchase", async () => {
    const res = await call(users.buyer!.token, "POST", `/contributions/${modelId}/download-link`);
    expect(res.statusCode).toBe(403);
    const view = await call(users.buyer!.token, "POST", `/contributions/${texC}/view-link`);
    expect(view.statusCode).toBe(403);
    expect((await call(undefined, "GET", `/files/${randomUUID()}`)).statusCode).toBe(404);
  });

  it("checkout (mock driver) grants the chosen layers and everything below them, nothing else", async () => {
    const res = await call(users.buyer!.token, "POST", `/models/${modelId}/checkout`, { contributionIds: [texC] });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("paid");

    const items = await prisma.purchaseItem.findMany({
      where: { purchaseId: res.json().purchaseId },
      orderBy: { priceCents: "asc" },
    });
    expect(items.map((i) => [i.artistId, i.priceCents])).toEqual([
      [users.alice!.id, 50],
      [users.carol!.id, 75],
    ]);
    const purchase = await prisma.purchase.findUniqueOrThrow({ where: { id: res.json().purchaseId } });
    expect(purchase).toMatchObject({ subtotalCents: 125, platformFeeCents: 30, totalCents: 155, status: "paid" });

    expect((await call(users.buyer!.token, "POST", `/contributions/${texC}/download-link`)).statusCode).toBe(200);
    expect((await call(users.buyer!.token, "POST", `/contributions/${texB}/download-link`)).statusCode).toBe(403);

    const again = await call(users.buyer!.token, "POST", `/models/${modelId}/checkout`, { contributionIds: [texC] });
    expect(again.json().status).toBe("owned");
  });

  it("upgrading only charges what is not owned yet", async () => {
    // B's texture is an alternative to the owned C: buying it again charges just B (base owned).
    const q = await call(users.buyer!.token, "POST", `/models/${modelId}/quote`, { contributionIds: [texB] });
    expect(q.json()).toMatchObject({ subtotalCents: 25 });
  });

  it("delivers a fingerprinted file through a single-use link", async () => {
    const link = await call(users.buyer!.token, "POST", `/contributions/${texC}/download-link`);
    const { url } = link.json();
    expect(url).toContain("/files/");
    const path_ = url.slice(url.indexOf(api));
    const file = await app.inject({ method: "GET", url: path_ });
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-disposition"]).toMatch(/attachment; filename="Fox-Hand-painted\.glb"/);
    expect(file.headers["cache-control"]).toBe("no-store");
    const body = file.rawPayload;
    const fp = readGlbFingerprint(body);
    expect(fp).toBeTruthy();
    const log = await prisma.downloadLog.findFirstOrThrow({ where: { fingerprint: fp! } });
    expect(log).toMatchObject({ userId: users.buyer!.id, contributionId: texC });

    const replay = await app.inject({ method: "GET", url: path_ });
    expect(replay.statusCode).toBe(404);
  });

  it("expired links are refused", async () => {
    const link = await call(users.buyer!.token, "POST", `/contributions/${texC}/download-link`);
    const token = link.json().url.split("/files/")[1];
    await prisma.downloadLog.update({ where: { id: token }, data: { createdAt: new Date(Date.now() - 3600_000) } });
    expect((await app.inject({ method: "GET", url: `${api}/files/${token}` })).statusCode).toBe(404);
  });

  it("view links work repeatedly within their lifetime", async () => {
    const link = await call(users.buyer!.token, "POST", `/contributions/${texC}/view-link`);
    const path_ = link.json().url.slice(link.json().url.indexOf(api));
    expect((await app.inject({ method: "GET", url: path_ })).statusCode).toBe(200);
    const second = await app.inject({ method: "GET", url: path_ });
    expect(second.statusCode).toBe(200);
    expect(second.headers["content-disposition"]).toBeUndefined();
  });

  it("enforces the daily download quota per file", async () => {
    await prisma.downloadLog.createMany({
      data: Array.from({ length: 10 }, () => ({
        userId: users.buyer!.id,
        contributionId: modelId,
        fingerprint: "x",
        kind: "download",
      })),
    });
    const res = await call(users.buyer!.token, "POST", `/contributions/${modelId}/download-link`);
    expect(res.statusCode).toBe(429);
  });

  it("artists are paid what they charged once they set up payouts; earnings wait until then", async () => {
    const before = await call(users.alice!.token, "GET", "/artist/payouts");
    expect(before.json()).toMatchObject({ connected: false, pendingCents: 50, paidCents: 0 });
    expect((await call(users.buyer!.token, "GET", "/artist/payouts")).statusCode).toBe(403);

    const onboarding = await call(users.alice!.token, "POST", "/artist/payouts/onboarding");
    expect(onboarding.statusCode).toBe(200);
    const after = await call(users.alice!.token, "GET", "/artist/payouts");
    expect(after.json()).toMatchObject({ connected: true, payoutsEnabled: true, pendingCents: 0, paidCents: 50 });
    const item = await prisma.purchaseItem.findFirstOrThrow({ where: { artistId: users.alice!.id } });
    expect(item).toMatchObject({ payoutStatus: "transferred" });
    expect(item.stripeTransferId).toMatch(/^mock_tr_/);
  });

  it("a replayed or concurrent payment confirmation settles the order and pays artists once", async () => {
    const { fulfilPurchase } = await import("./modules/payments/service.js");
    const { loadEnv } = await import("./env.js");
    const item = await prisma.purchaseItem.findFirstOrThrow({ where: { artistId: users.alice!.id } });
    const before = await prisma.purchase.findUniqueOrThrow({ where: { id: item.purchaseId } });
    // Rewind the payout as if the first webhook had crashed half-way.
    await prisma.purchaseItem.update({
      where: { id: item.id },
      data: { payoutStatus: "pending", stripeTransferId: null, transferredAt: null },
    });

    const keys = new Map<string, string>(); // idempotency key -> transfer id, like Stripe
    let calls = 0;
    const provider = {
      name: "stripe",
      async transfer(input: { idempotencyKey: string }) {
        calls++;
        if (!keys.has(input.idempotencyKey)) keys.set(input.idempotencyKey, `tr_${keys.size + 1}`);
        return { transferId: keys.get(input.idempotencyKey)! };
      },
    } as never;
    const ctx = { env: loadEnv(), provider, log: app.log };

    await Promise.all([
      fulfilPurchase(ctx, item.purchaseId, "pi_1"),
      fulfilPurchase(ctx, item.purchaseId, "pi_1"),
    ]);
    await fulfilPurchase(ctx, item.purchaseId, "pi_1");

    expect(keys.size).toBe(1); // every attempt used the same idempotency key: Stripe would pay once
    expect(calls).toBeGreaterThanOrEqual(1);
    const after = await prisma.purchase.findUniqueOrThrow({ where: { id: item.purchaseId } });
    expect(after.status).toBe("paid");
    expect(after.paidAt).toEqual(before.paidAt); // not re-stamped by the replays
    const paid = await prisma.purchaseItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(paid.payoutStatus).toBe("transferred");
  });

  it("local /uploads cannot read outside the upload dir or skip the signature of private files", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const outside = mkdtempSync(path.join(tmpdir(), "gons-outside-"));
    writeFileSync(path.join(outside, "secret.txt"), "TOP-SECRET");
    mkdirSync(path.join(uploadDir, "models"), { recursive: true });
    writeFileSync(path.join(uploadDir, "models", "paid.glb"), glb());
    try {
      const get = (u: string) => app.inject({ method: "GET", url: u });
      // absolute path outside the upload dir
      expect((await get(`/uploads/${outside}/secret.txt`)).body).not.toContain("TOP-SECRET");
      expect((await get(`/uploads//${outside}/secret.txt`)).body).not.toContain("TOP-SECRET");
      // absolute path to a private file must not skip the signature check
      expect((await get(`/uploads/${uploadDir}/models/paid.glb`)).statusCode).toBe(404);
      expect((await get(`/uploads/previews/..%2fmodels/paid.glb`)).statusCode).not.toBe(200);
      // the legitimate private URL still needs its signature
      expect((await get(`/uploads/models/paid.glb`)).statusCode).toBe(403);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("the stripe webhook is closed when the stripe driver is not in use", async () => {
    const res = await app.inject({
      method: "POST",
      url: `${api}/webhooks/stripe`,
      headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=bad" },
      payload: "{}",
    });
    expect(res.statusCode).toBe(400);
  });
});
