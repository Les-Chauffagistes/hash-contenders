-- AlterEnum
ALTER TYPE "PayoutStatus" ADD VALUE 'cancelled';

-- CreateTable
CREATE TABLE "deleted_account" (
    "userId" BIGINT NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deleted_account_pkey" PRIMARY KEY ("userId")
);

-- AlterTable
ALTER TABLE "battle_settlement" ADD COLUMN "forfeited" BIGINT NOT NULL DEFAULT 0;
