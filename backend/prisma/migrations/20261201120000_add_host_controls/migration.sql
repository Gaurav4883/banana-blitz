-- AlterTable
ALTER TABLE "GameSession" ADD COLUMN     "inviteCode" TEXT,
ADD COLUMN     "kickedUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Give games made before this migration a code (8 hex characters, upper case)
UPDATE "GameSession" SET "inviteCode" = upper(substr(md5(random()::text || "id"), 1, 8));

ALTER TABLE "GameSession" ALTER COLUMN "inviteCode" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "GameSession_inviteCode_key" ON "GameSession"("inviteCode");
