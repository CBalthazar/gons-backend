# GONS backend

`Fastify 5 + TypeScript + zod + Prisma (Postgres) + Redis + S3/MinIO`. Matches `../frontend` contract.

## Quickstart

```sh
cp .env.example .env
npm install
npm run db:up            # postgres + redis + minio
npx prisma migrate dev   # creates tables
npm run prisma:seed      # buyer/artist/colorist/mod/admin@gons.test + Duck/Fox (Fox has 2 competing texturings and a rig)
npm run dev              # :3000, docs at /docs
```

Frontend integration:

```sh
# ../frontend/.env
VITE_API_URL=http://localhost:3000/api/v1
VITE_USE_MOCK_AUTH=false
```

> Frontend must send `withCredentials:true`, keep `accessToken` in memory (Pinia),
> and silent-refresh via `POST /auth/refresh` on `401` (see plan).

## Auth model

* `POST /auth/register|login -> {user,accessToken}` + `HttpOnly;SameSite=Lax` refresh cookie scoped to `/api/v1/auth`.
* `POST /auth/refresh` rotates (reuse detection revokes family).
* `GET /auth/me` via `Authorization: Bearer <access>`.
* `POST /auth/logout`, `POST /auth/forgot-password -> 204` (anti-enumeration).
* Roles: `buyer`, `artist`, `moderator`, `admin`. Artists are approved through `POST /artist-requests` + moderation.

## Catalog: assets built in layers

An **asset** (`Model`) is a graph of **contributions**. Each contribution is one artist's work at one
production stage (`model, detailing, retopology, uv_mapping, unwrapping, texturing, rigging, animation,
lighting, rendering, other`), has its own price and file, and lists the contributions it is **built on**
(`parentIds`). Layers stack (parent -> child); alternatives sit side by side (same parent).

Example: A uploads the model (0.50). B (0.25) and C (0.75) each texture it. The buyer picks B and pays
0.75, or C and pays 1.25 (before the platform fee). Picking something brings everything it is built on;
two alternatives of the same stage cannot be combined (unless one is built on the other).

* `GET /models?search&tags&sort&page&pageSize`, `GET /models/:id` (detail includes the contribution graph, with `owned` flags when signed in).
* `GET /formats`: accepted extensions: `glb gltf obj fbx stl ply dae 3mf` (viewable in 3D), `blend zip` (download-only), `png jpg webp` (images).
  Files are validated by **content** (magic bytes/structure), not by extension or MIME. `.gltf` must be self-contained.
* `POST /models` (artist|admin, multipart `file`, `preview?`, fields) creates the asset and its base contribution, `pending`.
* `POST /models/:id/contributions` (artist|admin, multipart `file`, `preview?`, `stage`, `title`, `priceCents`, `parentIds`) adds a layer or an alternative on published work, `pending`.
* `GET /me/contributions`: an artist's uploads with status and sales.
* Moderation (moderator|admin): `GET /moderation/queue`, `POST /moderation/:id/{approve,reject}` (assets);
  `GET /moderation/contributions`, `POST /moderation/contributions/:id/{approve,reject}` (a layer needs its parents published first).

## Buying

* `POST /models/:id/quote {contributionIds}` returns lines, `subtotalCents` (artists' prices minus what you already own), `platformFeeCents`, `totalCents`.
* `POST /models/:id/checkout {contributionIds}` returns `{status: owned|paid|pending, url?}`. `pending` means redirect to Stripe Checkout.
* `GET /me/purchases`.
* Prices are read from the DB at checkout and snapshotted on the order; the client never sends a price.
* The buyer pays `subtotal + fee`, with fee = `max(PLATFORM_FEE_MIN_CENTS, PLATFORM_FEE_PERCENT% of subtotal)`.
  Artists receive exactly the price they set. Card fees come out of the platform fee, hence the floor.

### Paying artists (Stripe Connect)

Separate charges and transfers: the buyer pays the platform once; when the webhook confirms payment, each
artist's share is transferred to their **Express connected account**. Artists are *not* asked for Stripe at
sign-up: they onboard on demand (`POST /artist/payouts/onboarding` returns the hosted Stripe page,
`GET /artist/payouts` the balance). Earnings from before onboarding stay `pending` in `PurchaseItem` and are
paid out as soon as Stripe reports the account ready (`account.updated` webhook).

Local Stripe: set `PAYMENT_DRIVER=stripe` plus the keys, then
`stripe listen --forward-to localhost:3000/api/v1/webhooks/stripe`.
Webhook events used: `checkout.session.completed|async_payment_succeeded|expired`, `account.updated`.
`PAYMENT_DRIVER=mock` (default outside production, refused in production) settles instantly with fake transfers.

## Files and anti-piracy

Model files are private and never exposed by a URL in a catalog response (only preview images are).

* `POST /contributions/:id/download-link` (auth + entitled + daily quota) returns a one-time URL valid `DOWNLOAD_LINK_TTL` seconds.
* `POST /contributions/:id/view-link` is the same for the in-browser 3D viewer (reusable for 5 min, no quota).
* `GET /files/:token` streams the file through the API with a **per-delivery fingerprint** embedded
  (glb/gltf `asset.extras.gonsLicense`, obj/ply comment) and a `DownloadLog` row (user, file, IP, fingerprint),
  so a leaked copy traces back to a purchase. `Cache-Control: no-store`, `nosniff`.
* Entitlement = author, staff, free contribution, or a paid order containing it.

This deters and traces. Nothing stops a buyer from re-sharing what they legitimately received.

## Tests

`npm test` runs unit tests. `src/flow.test.ts` (upload -> review -> quote -> pay -> download -> payout) needs a
migrated scratch database and is skipped without it:

```sh
TEST_DATABASE_URL=postgresql://gons:gons@localhost:5432/gons_test?schema=public npx prisma migrate deploy
TEST_DATABASE_URL=... npm test
```
