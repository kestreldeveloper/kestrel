ALTER TABLE "payment_claims" DROP CONSTRAINT "payment_claims_kind_ck";--> statement-breakpoint
DROP INDEX "payment_hints_order_tx_uq";--> statement-breakpoint
DROP INDEX "payment_hints_batch_tx_uq";--> statement-breakpoint
ALTER TABLE "payment_hints" ADD COLUMN "source" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_hints_order_tx_uq" ON "payment_hints" USING btree ("order_id","source","tx_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_hints_batch_tx_uq" ON "payment_hints" USING btree ("batch_id","source","tx_hash");--> statement-breakpoint
ALTER TABLE "payment_claims" ADD CONSTRAINT "payment_claims_kind_ck" CHECK ("payment_claims"."kind" in ('deposit', 'fee', 'funding'));