-- CreateTable
CREATE TABLE "shop_settings" (
    "shop" TEXT NOT NULL PRIMARY KEY,
    "countryCode" TEXT,
    "lookbackDays" INTEGER NOT NULL DEFAULT 30,
    "progressiveReductions" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "price_points" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "productGid" TEXT,
    "variantGid" TEXT NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "priceMinor" BIGINT NOT NULL,
    "compareAtPriceMinor" BIGINT,
    "recordedAt" DATETIME NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'PRODUCT_UPDATE_WEBHOOK',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "reduction_sessions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "variantGid" TEXT NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "startedAt" DATETIME NOT NULL,
    "endedAt" DATETIME,
    "referencePriceMinor" BIGINT NOT NULL,
    "referenceMethod" TEXT NOT NULL,
    "lookbackDays" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "price_points_shop_variantGid_recordedAt_idx" ON "price_points"("shop", "variantGid", "recordedAt");

-- CreateIndex
CREATE INDEX "price_points_shop_productGid_idx" ON "price_points"("shop", "productGid");

-- CreateIndex
CREATE INDEX "reduction_sessions_shop_variantGid_startedAt_idx" ON "reduction_sessions"("shop", "variantGid", "startedAt");
