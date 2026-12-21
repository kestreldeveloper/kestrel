ALTER TABLE "batches" ALTER COLUMN "status" SET DEFAULT 'building';--> statement-breakpoint
ALTER TABLE "batch_rows" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "batch_rows" ADD COLUMN "email_enc" text;--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "payer" text;--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "pay_hash" text;--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "pay_calls" jsonb;--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "pay_total" numeric(78, 0);--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "pay_fee" numeric(78, 0);--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "pay_locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "pay_tx_hash" text;--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "pay_fee_tx_hash" text;--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "pay_submitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "batches" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "built_ops" ADD COLUMN "pay_path" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "batch_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "batches_pay_hash_uq" ON "batches" USING btree ("pay_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "batches_pay_tx_hash_uq" ON "batches" USING btree ("pay_tx_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "batches_pay_fee_tx_hash_uq" ON "batches" USING btree ("pay_fee_tx_hash");--> statement-breakpoint
CREATE INDEX "orders_batch_idx" ON "orders" USING btree ("batch_id");--> statement-breakpoint
ALTER TABLE "built_ops" ADD CONSTRAINT "built_ops_pay_path_ck" CHECK ("built_ops"."pay_path" in ('batch', 'contract'));