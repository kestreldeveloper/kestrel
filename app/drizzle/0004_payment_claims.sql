CREATE TABLE "payment_claims" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"kind" text NOT NULL,
	"order_id" text,
	"batch_id" text,
	"amount" numeric(78, 0) NOT NULL,
	"asset" text NOT NULL,
	"source" text NOT NULL,
	"block" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_claims_kind_ck" CHECK ("payment_claims"."kind" in ('deposit', 'fee')),
	CONSTRAINT "payment_claims_owner_ck" CHECK ("payment_claims"."order_id" is not null or "payment_claims"."batch_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "payment_hints" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" text,
	"batch_id" text,
	"tx_hash" text NOT NULL,
	"user_op_hash" text,
	"state" text DEFAULT 'new' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_at" timestamp with time zone,
	CONSTRAINT "payment_hints_owner_ck" CHECK ("payment_hints"."order_id" is not null or "payment_hints"."batch_id" is not null)
);
--> statement-breakpoint
DROP INDEX "batches_pay_tx_hash_uq";--> statement-breakpoint
DROP INDEX "batches_pay_fee_tx_hash_uq";--> statement-breakpoint
DROP INDEX "built_ops_tx_hash_uq";--> statement-breakpoint
DROP INDEX "built_ops_fee_tx_hash_uq";--> statement-breakpoint
DROP INDEX "orders_tx_hash_uq";--> statement-breakpoint
ALTER TABLE "payment_claims" ADD CONSTRAINT "payment_claims_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_hints" ADD CONSTRAINT "payment_hints_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_claims_log_uq" ON "payment_claims" USING btree ("chain_id","tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "payment_claims_order_idx" ON "payment_claims" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "payment_claims_batch_idx" ON "payment_claims" USING btree ("batch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_hints_order_tx_uq" ON "payment_hints" USING btree ("order_id","tx_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_hints_batch_tx_uq" ON "payment_hints" USING btree ("batch_id","tx_hash");--> statement-breakpoint
CREATE INDEX "payment_hints_tx_idx" ON "payment_hints" USING btree ("tx_hash");--> statement-breakpoint
CREATE INDEX "batches_pay_tx_hash_idx" ON "batches" USING btree ("pay_tx_hash");--> statement-breakpoint
CREATE INDEX "batches_pay_fee_tx_hash_idx" ON "batches" USING btree ("pay_fee_tx_hash");--> statement-breakpoint
CREATE INDEX "built_ops_tx_hash_idx" ON "built_ops" USING btree ("tx_hash");--> statement-breakpoint
CREATE INDEX "built_ops_fee_tx_hash_idx" ON "built_ops" USING btree ("fee_tx_hash");--> statement-breakpoint
CREATE INDEX "orders_tx_hash_idx" ON "orders" USING btree ("tx_hash");