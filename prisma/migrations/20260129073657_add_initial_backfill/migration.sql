-- CreateTable
CREATE TABLE "initial_backfills" (
    "shop" TEXT NOT NULL PRIMARY KEY,
    "cursor" TEXT,
    "processedCount" INTEGER NOT NULL DEFAULT 0,
    "completedAt" DATETIME,
    "lastError" TEXT,
    "updatedAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
