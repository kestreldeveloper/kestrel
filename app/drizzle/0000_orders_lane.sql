CREATE TYPE "public"."order_status" AS ENUM('quoted', 'built', 'landed', 'bridged', 'paid', 'fulfilled', 'refunded', 'expired', 'review');--> statement-breakpoint
CREATE TYPE "public"."pay_with" AS ENUM('USDG', 'ETH');--> statement-breakpoint
CREATE TYPE "public"."refund_source" AS ENUM('relay', 'provider', 'owner');--> statement-breakpoint
CREATE TYPE "public"."tx_state" AS ENUM('none', 'submitted', 'landed', 'reverted', 'refused');--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" text,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"from_status" "order_status",
	"to_status" "order_status",
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "built_ops" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"hash" text NOT NULL,
	"nonce" text,
	"relay_request_id" text NOT NULL,
	"pay_with" "pay_with" DEFAULT 'USDG' NOT NULL,
	"amount_in" numeric(78, 0) NOT NULL,
	"depository" text NOT NULL,
	"fee_recipient" text NOT NULL,
	"fee_amount" numeric(78, 0) NOT NULL,
	"calls" jsonb NOT NULL,
	"open" boolean DEFAULT true NOT NULL,
	"tx_hash" text,
	"fee_tx_hash" text,
	"tx_state" "tx_state" DEFAULT 'none' NOT NULL,
	"tx_reason" text,
	"submitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"batch_id" text,
	"provider_card_id" text NOT NULL,
	"product_id" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"last4" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"entry_ref" text NOT NULL,
	"org_id" text,
	"order_id" text,
	"account" text NOT NULL,
	"debit" bigint DEFAULT 0 NOT NULL,
	"credit" bigint DEFAULT 0 NOT NULL,
	"asset_amt" numeric(78, 0) NOT NULL,
	"asset" text NOT NULL,
	"chain" integer NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text,
	"kind" text DEFAULT 'single' NOT NULL,
	"status" "order_status" NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"payer_address" text NOT NULL,
	"product_id" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"provider_fee_micros" bigint NOT NULL,
	"relay_fee_micros" bigint NOT NULL,
	"kestrel_fee_micros" bigint NOT NULL,
	"pay_with" "pay_with" DEFAULT 'USDG' NOT NULL,
	"amount_in" numeric(78, 0) NOT NULL,
	"total" numeric(78, 0) NOT NULL,
	"eth_usd_price8" numeric(78, 0),
	"total_micros" bigint NOT NULL,
	"max_total_micros" bigint NOT NULL,
	"origin_chain" integer NOT NULL,
	"origin_asset" text NOT NULL,
	"relay_request_id" text NOT NULL,
	"provider_invoice_id" text NOT NULL,
	"invoice_expires_at" timestamp with time zone NOT NULL,
	"locked_until" timestamp with time zone NOT NULL,
	"recipient_email_hash" text NOT NULL,
	"tx_hash" text,
	"user_op_hash" text,
	"issue_attempts" integer DEFAULT 0 NOT NULL,
	"review_reason" text,
	"support_id" text,
	"landed_at" timestamp with time zone,
	"bridged_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"fulfilled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_events" (
	"id" text PRIMARY KEY NOT NULL,
	"event" text NOT NULL,
	"provider_card_id" text,
	"provider_invoice_id" text,
	"payload_hash" text NOT NULL,
	"order_id" text,
	"received_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone,
	"ts" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "receipts" (
	"order_hash" text NOT NULL,
	"order_id" text,
	"relay_request_id" text NOT NULL,
	"amount_in" numeric(78, 0) NOT NULL,
	"fee" numeric(78, 0) NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block" bigint NOT NULL,
	"anchored_root" text,
	"ts" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"asset" text NOT NULL,
	"amount" bigint NOT NULL,
	"to_address" text NOT NULL,
	"tx_hash" text NOT NULL,
	"source" "refund_source" NOT NULL,
	"reason" text NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "built_ops" ADD CONSTRAINT "built_ops_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cards" ADD CONSTRAINT "cards_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_order_idx" ON "audit_log" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "built_ops_one_open_per_order" ON "built_ops" USING btree ("order_id") WHERE "built_ops"."open";--> statement-breakpoint
CREATE UNIQUE INDEX "built_ops_hash_uq" ON "built_ops" USING btree ("hash");--> statement-breakpoint
CREATE UNIQUE INDEX "built_ops_tx_hash_uq" ON "built_ops" USING btree ("tx_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "built_ops_fee_tx_hash_uq" ON "built_ops" USING btree ("fee_tx_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "cards_provider_card_id_uq" ON "cards" USING btree ("provider_card_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cards_order_id_uq" ON "cards" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_entries_ref_account_uq" ON "ledger_entries" USING btree ("entry_ref","account");--> statement-breakpoint
CREATE INDEX "ledger_entries_order_idx" ON "ledger_entries" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_relay_request_id_uq" ON "orders" USING btree ("relay_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_provider_invoice_id_uq" ON "orders" USING btree ("provider_invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_tx_hash_uq" ON "orders" USING btree ("tx_hash");--> statement-breakpoint
CREATE INDEX "orders_status_idx" ON "orders" USING btree ("status");--> statement-breakpoint
CREATE INDEX "provider_events_card_idx" ON "provider_events" USING btree ("provider_card_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_tx_log_uq" ON "receipts" USING btree ("tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "receipts_order_hash_idx" ON "receipts" USING btree ("order_hash");--> statement-breakpoint
CREATE INDEX "receipts_relay_request_id_idx" ON "receipts" USING btree ("relay_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_tx_hash_uq" ON "refunds" USING btree ("tx_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_order_id_uq" ON "refunds" USING btree ("order_id");