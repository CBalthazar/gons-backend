-- Rename role `seller` -> `artist` and SellerRequest -> ArtistRequest, preserving data.
ALTER TYPE "Role" RENAME VALUE 'seller' TO 'artist';

ALTER TYPE "SellerRequestStatus" RENAME TO "ArtistRequestStatus";
ALTER TABLE "SellerRequest" RENAME TO "ArtistRequest";
ALTER TABLE "ArtistRequest" RENAME CONSTRAINT "SellerRequest_pkey" TO "ArtistRequest_pkey";
ALTER TABLE "ArtistRequest" RENAME CONSTRAINT "SellerRequest_userId_fkey" TO "ArtistRequest_userId_fkey";
ALTER TABLE "ArtistRequest" RENAME CONSTRAINT "SellerRequest_deciderId_fkey" TO "ArtistRequest_deciderId_fkey";
ALTER INDEX "SellerRequest_userId_idx" RENAME TO "ArtistRequest_userId_idx";
ALTER INDEX "SellerRequest_status_createdAt_idx" RENAME TO "ArtistRequest_status_createdAt_idx";
