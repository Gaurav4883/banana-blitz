-- AlterTable
ALTER TABLE "Puzzle" ADD COLUMN     "fromCache" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "CachedPuzzle" (
    "id" TEXT NOT NULL,
    "questionUrl" TEXT NOT NULL,
    "solution" DOUBLE PRECISION NOT NULL,
    "timesServed" INTEGER NOT NULL DEFAULT 0,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastServedAt" TIMESTAMP(3),

    CONSTRAINT "CachedPuzzle_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CachedPuzzle_questionUrl_key" ON "CachedPuzzle"("questionUrl");

-- CreateIndex
CREATE INDEX "CachedPuzzle_timesServed_idx" ON "CachedPuzzle"("timesServed");

-- Fill the bank with every puzzle we already have
INSERT INTO "CachedPuzzle" ("id", "questionUrl", "solution", "fetchedAt")
SELECT DISTINCT ON ("questionUrl") 'mig' || md5("questionUrl"), "questionUrl", "solution", "createdAt"
FROM "Puzzle"
ORDER BY "questionUrl", "createdAt" DESC;
