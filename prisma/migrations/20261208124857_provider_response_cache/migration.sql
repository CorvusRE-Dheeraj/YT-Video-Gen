-- CreateTable
CREATE TABLE "ProviderResponseCache" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "cacheKey" TEXT NOT NULL,
    "response" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProviderResponseCache_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProviderResponseCache_expiresAt_idx" ON "ProviderResponseCache"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderResponseCache_provider_cacheKey_key" ON "ProviderResponseCache"("provider", "cacheKey");
