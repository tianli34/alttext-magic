-- CreateEnum
CREATE TYPE "GenerationBatchStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'FAILED');

-- AlterTable
ALTER TABLE "alt_draft" ADD COLUMN     "batch_id" TEXT;

-- AlterTable
ALTER TABLE "overage_pack_purchase" ALTER COLUMN "price_cents" DROP DEFAULT;

-- CreateTable
CREATE TABLE "generation_batch" (
    "id" TEXT NOT NULL,
    "shop_id" TEXT NOT NULL,
    "status" "GenerationBatchStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "total_count" INTEGER NOT NULL DEFAULT 0,
    "completed_count" INTEGER NOT NULL DEFAULT 0,
    "skipped_count" INTEGER NOT NULL DEFAULT 0,
    "failed_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "generation_batch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "generation_batch_shop_id_idx" ON "generation_batch"("shop_id");

-- CreateIndex
CREATE INDEX "alt_draft_batch_id_idx" ON "alt_draft"("batch_id");

-- RenameForeignKey
ALTER TABLE "scan_result_usage" RENAME CONSTRAINT "scan_result_usage_shop_id_scan_job_id_alt_plane_write_ta_fkey" TO "scan_result_usage_shop_id_scan_job_id_alt_plane_write_targ_fkey";

-- AddForeignKey
ALTER TABLE "generation_batch" ADD CONSTRAINT "generation_batch_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alt_draft" ADD CONSTRAINT "alt_draft_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "generation_batch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- RenameIndex
ALTER INDEX "scan_result_target_shop_id_scan_job_id_alt_plane_write_t_idx" RENAME TO "scan_result_target_shop_id_scan_job_id_alt_plane_write_targ_idx";

-- RenameIndex
ALTER INDEX "scan_result_target_shop_id_scan_job_id_alt_plane_write_t_key" RENAME TO "scan_result_target_shop_id_scan_job_id_alt_plane_write_targ_key";

-- RenameIndex
ALTER INDEX "scan_result_usage_shop_id_scan_job_id_alt_plane_write_t_idx" RENAME TO "scan_result_usage_shop_id_scan_job_id_alt_plane_write_targe_idx";
