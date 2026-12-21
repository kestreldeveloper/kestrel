CREATE TABLE "receipt_hours" (
	"hour" bigint PRIMARY KEY NOT NULL,
	"root" text NOT NULL,
	"leaf_count" integer NOT NULL,
	"status" text DEFAULT 'sealed' NOT NULL,
	"chain_root" text,
	"tx_hash" text,
	"tx_nonce" integer,
	"tx_raw" text,
	"tx_sent_at" timestamp with time zone,
	"sealed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"anchored_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	CONSTRAINT "receipt_hours_status_ck" CHECK ("receipt_hours"."status" in ('sealed', 'anchored', 'mismatch'))
);
--> statement-breakpoint
CREATE TABLE "receipt_leaves" (
	"order_id" text PRIMARY KEY NOT NULL,
	"hour" bigint NOT NULL,
	"leaf" text NOT NULL,
	"fields" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "receipt_hours_status_idx" ON "receipt_hours" USING btree ("status");--> statement-breakpoint
CREATE INDEX "receipt_leaves_hour_idx" ON "receipt_leaves" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "orders_landed_at_idx" ON "orders" USING btree ("landed_at");