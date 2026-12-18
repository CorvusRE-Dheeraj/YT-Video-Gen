-- Local Stock Media Library: descriptive metadata for uploaded stock footage and photos.
-- Additive only: existing rows keep their data (new columns are nullable or default to an empty array).
ALTER TABLE "MediaAsset" ADD COLUMN "title" TEXT;
ALTER TABLE "MediaAsset" ADD COLUMN "description" TEXT;
ALTER TABLE "MediaAsset" ADD COLUMN "category" TEXT;
ALTER TABLE "MediaAsset" ADD COLUMN "tags" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateIndex
CREATE INDEX "MediaAsset_ownerId_source_idx" ON "MediaAsset"("ownerId", "source");
