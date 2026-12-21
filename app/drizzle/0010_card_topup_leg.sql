ALTER TYPE "public"."order_status" ADD VALUE 'issued';--> statement-breakpoint
ALTER TYPE "public"."order_status" ADD VALUE 'unfunded';--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "leg" text DEFAULT 'card' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "parent_order_id" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "topup_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "topup_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "issued_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "orders_parent_idx" ON "orders" USING btree ("parent_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_one_open_topup_leg_uq" ON "orders" USING btree ("parent_order_id") WHERE leg = 'topup' and status in ('built', 'landed', 'bridged', 'paid', 'review');--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_leg_ck" CHECK ("orders"."leg" in ('card', 'topup') and ("orders"."leg" = 'card') = ("orders"."parent_order_id" is null));