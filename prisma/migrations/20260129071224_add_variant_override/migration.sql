-- CreateTable
CREATE TABLE "variant_overrides" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "variantGid" TEXT NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "overridePriceMinor" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "variant_overrides_shop_variantGid_idx" ON "variant_overrides"("shop", "variantGid");

-- CreateIndex
CREATE UNIQUE INDEX "variant_overrides_shop_variantGid_currencyCode_key" ON "variant_overrides"("shop", "variantGid", "currencyCode");
