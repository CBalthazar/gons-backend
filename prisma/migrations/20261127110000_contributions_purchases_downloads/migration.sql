-- CreateEnum
CREATE TYPE "ContributionStage" AS ENUM ('model', 'detailing', 'retopology', 'uv_mapping', 'unwrapping', 'texturing', 'rigging', 'animation', 'lighting', 'rendering', 'other');

-- CreateEnum
CREATE TYPE "PurchaseStatus" AS ENUM ('pending', 'paid', 'expired', 'refunded');

-- CreateEnum
CREATE TYPE "PayoutStatus" AS ENUM ('pending', 'transferred', 'failed');

-- DropIndex
DROP INDEX "Purchase_userId_modelId_key";

-- AlterTable
ALTER TABLE "ModerationAction" ADD COLUMN     "contributionId" TEXT;

-- AlterTable (expand: subtotal/total start nullable, backfilled below, then made NOT NULL)
ALTER TABLE "Purchase"
ADD COLUMN     "paidAt" TIMESTAMP(3),
ADD COLUMN     "platformFeeCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "status" "PurchaseStatus" NOT NULL DEFAULT 'pending',
ADD COLUMN     "stripePaymentIntentId" TEXT,
ADD COLUMN     "stripeSessionId" TEXT,
ADD COLUMN     "subtotalCents" INTEGER,
ADD COLUMN     "totalCents" INTEGER;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "stripeAccountId" TEXT,
ADD COLUMN     "stripePayoutsEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "Contribution" (
    "id" TEXT NOT NULL,
    "modelId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "stage" "ContributionStage" NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "priceCents" INTEGER NOT NULL DEFAULT 0,
    "fileKey" TEXT NOT NULL,
    "fileFormat" TEXT NOT NULL,
    "fileSizeBytes" INTEGER,
    "previewKey" TEXT,
    "status" "ModelStatus" NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Contribution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContributionParent" (
    "childId" TEXT NOT NULL,
    "parentId" TEXT NOT NULL,

    CONSTRAINT "ContributionParent_pkey" PRIMARY KEY ("childId","parentId")
);

-- CreateTable
CREATE TABLE "PurchaseItem" (
    "id" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "contributionId" TEXT NOT NULL,
    "artistId" TEXT NOT NULL,
    "priceCents" INTEGER NOT NULL,
    "payoutStatus" "PayoutStatus" NOT NULL DEFAULT 'pending',
    "stripeTransferId" TEXT,
    "transferredAt" TIMESTAMP(3),

    CONSTRAINT "PurchaseItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DownloadLog" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "contributionId" TEXT NOT NULL,
    "purchaseId" TEXT,
    "fingerprint" TEXT NOT NULL,
    "ip" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "usedAt" TIMESTAMP(3),

    CONSTRAINT "DownloadLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Contribution_modelId_status_idx" ON "Contribution"("modelId", "status");

-- CreateIndex
CREATE INDEX "Contribution_authorId_idx" ON "Contribution"("authorId");

-- CreateIndex
CREATE INDEX "ContributionParent_parentId_idx" ON "ContributionParent"("parentId");

-- CreateIndex
CREATE INDEX "PurchaseItem_contributionId_idx" ON "PurchaseItem"("contributionId");

-- CreateIndex
CREATE INDEX "PurchaseItem_artistId_payoutStatus_idx" ON "PurchaseItem"("artistId", "payoutStatus");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseItem_purchaseId_contributionId_key" ON "PurchaseItem"("purchaseId", "contributionId");

-- CreateIndex
CREATE INDEX "DownloadLog_userId_createdAt_idx" ON "DownloadLog"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "DownloadLog_contributionId_idx" ON "DownloadLog"("contributionId");

-- CreateIndex
CREATE UNIQUE INDEX "Purchase_stripeSessionId_key" ON "Purchase"("stripeSessionId");

-- CreateIndex
CREATE INDEX "Purchase_userId_modelId_idx" ON "Purchase"("userId", "modelId");

-- CreateIndex
CREATE INDEX "Purchase_status_createdAt_idx" ON "Purchase"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "User_stripeAccountId_key" ON "User"("stripeAccountId");

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_contributionId_fkey" FOREIGN KEY ("contributionId") REFERENCES "Contribution"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contribution" ADD CONSTRAINT "Contribution_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "Model"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contribution" ADD CONSTRAINT "Contribution_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContributionParent" ADD CONSTRAINT "ContributionParent_childId_fkey" FOREIGN KEY ("childId") REFERENCES "Contribution"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContributionParent" ADD CONSTRAINT "ContributionParent_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Contribution"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_contributionId_fkey" FOREIGN KEY ("contributionId") REFERENCES "Contribution"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DownloadLog" ADD CONSTRAINT "DownloadLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DownloadLog" ADD CONSTRAINT "DownloadLog_contributionId_fkey" FOREIGN KEY ("contributionId") REFERENCES "Contribution"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DownloadLog" ADD CONSTRAINT "DownloadLog_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Backfill: every existing Model becomes a root contribution (same id) holding its file and price.
INSERT INTO "Contribution" ("id","modelId","authorId","stage","title","description","priceCents","fileKey","fileFormat","fileSizeBytes","previewKey","status","createdAt")
SELECT "id","id","authorId",'model',"name",NULL,"priceCents","fileKey","fileFormat","fileSizeBytes","previewKey","status","createdAt"
FROM "Model";

-- Backfill: existing (simulated) purchases become paid orders with one item on the root contribution.
UPDATE "Purchase" SET "subtotalCents" = "pricePaidCents", "totalCents" = "pricePaidCents", "status" = 'paid', "paidAt" = "createdAt";
ALTER TABLE "Purchase" ALTER COLUMN "subtotalCents" SET NOT NULL, ALTER COLUMN "totalCents" SET NOT NULL;

-- Legacy purchases were never really charged: mark their payout as already settled so no transfer is attempted.
INSERT INTO "PurchaseItem" ("id","purchaseId","contributionId","artistId","priceCents","payoutStatus")
SELECT gen_random_uuid()::text, p."id", p."modelId", m."authorId", p."pricePaidCents", 'transferred'
FROM "Purchase" p JOIN "Model" m ON m."id" = p."modelId";

-- Contract: drop the columns that moved.
ALTER TABLE "Purchase" DROP COLUMN "pricePaidCents";
ALTER TABLE "Model" DROP COLUMN "fileFormat", DROP COLUMN "fileKey", DROP COLUMN "fileSizeBytes";
