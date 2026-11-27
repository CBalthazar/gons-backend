import { promises as fs } from "node:fs";
import * as path from "node:path";
import argon2 from "argon2";
import { PrismaClient, type Role } from "@prisma/client";

const prisma = new PrismaClient();

const USERS: {
  email: string;
  username: string;
  password: string;
  roles: Role[];
}[] = [
  {
    email: "buyer@gons.test",
    username: "buyer",
    password: "Buyer1234",
    roles: ["buyer"],
  },
  {
    email: "artist@gons.test",
    username: "artist",
    password: "Artist1234",
    roles: ["buyer", "artist"],
  },
  {
    email: "colorist@gons.test",
    username: "colorist",
    password: "Colorist1234",
    roles: ["buyer", "artist"],
  },
  {
    email: "mod@gons.test",
    username: "mod",
    password: "Mod12345",
    roles: ["buyer", "moderator"],
  },
  {
    email: "admin@gons.test",
    username: "admin",
    password: "Admin1234",
    roles: ["buyer", "artist", "moderator", "admin"],
  },
];

async function main(): Promise<void> {
  await Promise.all(
    USERS.map(async (u) => {
      const passwordHash = await argon2.hash(u.password, {
        type: argon2.argon2id,
      });
      await prisma.user.upsert({
        where: { email: u.email },
        update: { username: u.username, passwordHash, roles: u.roles },
        create: {
          email: u.email,
          username: u.username,
          passwordHash,
          roles: u.roles,
        },
      });
    }),
  );
  const artist = await prisma.user.findUnique({
    where: { email: "artist@gons.test" },
  });
  if (!artist) throw new Error("seed: artist missing");

  const colorist = await prisma.user.findUnique({
    where: { email: "colorist@gons.test" },
  });
  if (!colorist) throw new Error("seed: colorist missing");

  // Copy Khronos CC0 fixtures from frontend for local-driver dev. The same Fox file stands in
  // for every layer of the demo asset: only the graph and prices matter for the demo.
  const uploadDir = path.resolve(process.env.UPLOAD_DIR ?? "./uploads");
  const DUCK = "00000000-0000-4000-8000-000000000001";
  const FOX = "00000000-0000-4000-8000-000000000002";
  const FOX_AUTUMN = "00000000-0000-4000-8000-000000000012";
  const FOX_PAINTED = "00000000-0000-4000-8000-000000000013";
  const FOX_RIG = "00000000-0000-4000-8000-000000000014";
  const files: { src: string; key: string }[] = [
    { src: "../frontend/public/models/Duck.glb", key: `models/${DUCK}/${DUCK}.glb` },
    { src: "../frontend/public/models/Fox.glb", key: `models/${FOX}/${FOX}.glb` },
    { src: "../frontend/public/models/Fox.glb", key: `models/${FOX}/${FOX_AUTUMN}.glb` },
    { src: "../frontend/public/models/Fox.glb", key: `models/${FOX}/${FOX_PAINTED}.glb` },
    { src: "../frontend/public/models/Fox.glb", key: `models/${FOX}/${FOX_RIG}.glb` },
  ];
  await Promise.all(
    files.map(async (f) => {
      try {
        const buf = await fs.readFile(path.resolve(f.src));
        await fs.mkdir(path.dirname(path.join(uploadDir, f.key)), { recursive: true });
        await fs.writeFile(path.join(uploadDir, f.key), buf);
      } catch {
        /* fixtures optional in CI */
      }
    }),
  );
  const size = (key: string) => statSafe(path.join(uploadDir, key));

  if ((await prisma.model.count()) === 0) {
    await prisma.model.create({
      data: {
        id: DUCK,
        name: "Duck",
        description: "Khronos CC0 sample (free, personal license)",
        priceCents: 0,
        currency: "EUR",
        license: "personal",
        tags: ["animal", "low-poly", "free"],
        status: "published",
        authorId: artist.id,
        contributions: {
          create: {
            id: DUCK,
            authorId: artist.id,
            stage: "model",
            title: "Duck",
            priceCents: 0,
            fileKey: `models/${DUCK}/${DUCK}.glb`,
            fileFormat: "glb",
            fileSizeBytes: await size(`models/${DUCK}/${DUCK}.glb`),
            status: "published",
          },
        },
      },
    });
    await prisma.model.create({
      data: {
        id: FOX,
        name: "Fox",
        description: "Khronos CC0 sample. Base model, two competing texturings, and a rig.",
        priceCents: 50,
        currency: "EUR",
        license: "commercial",
        tags: ["animal", "low-poly"],
        status: "published",
        authorId: artist.id,
        contributions: {
          create: {
            id: FOX,
            authorId: artist.id,
            stage: "model",
            title: "Fox base model",
            priceCents: 50,
            fileKey: `models/${FOX}/${FOX}.glb`,
            fileFormat: "glb",
            fileSizeBytes: await size(`models/${FOX}/${FOX}.glb`),
            status: "published",
          },
        },
      },
    });
    const layer = async (
      id: string,
      stage: "texturing" | "rigging",
      title: string,
      priceCents: number,
      parentIds: string[],
      authorId: string,
    ) =>
      prisma.contribution.create({
        data: {
          id,
          modelId: FOX,
          authorId,
          stage,
          title,
          priceCents,
          fileKey: `models/${FOX}/${id}.glb`,
          fileFormat: "glb",
          fileSizeBytes: await size(`models/${FOX}/${id}.glb`),
          status: "published",
          parents: { create: parentIds.map((parentId) => ({ parentId })) },
        },
      });
    await layer(FOX_AUTUMN, "texturing", "Autumn palette", 25, [FOX], colorist.id);
    await layer(FOX_PAINTED, "texturing", "Hand-painted (polished)", 75, [FOX], artist.id);
    await layer(FOX_RIG, "rigging", "Game-ready rig", 100, [FOX_AUTUMN], colorist.id);
  }
  console.log("Seed OK: 5 users + catalog fixtures");
}

async function statSafe(p: string): Promise<number | null> {
  try {
    const s = await fs.stat(p);
    return s.size;
  } catch {
    return null;
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
