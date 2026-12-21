CREATE TABLE "auth_audit" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" text,
	"actor_member_id" text,
	"actor_principal" text NOT NULL,
	"action" text NOT NULL,
	"target_member_id" text,
	"proof_kind" "credential_kind",
	"proof_id" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auth_audit" ADD CONSTRAINT "auth_audit_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_audit_org_ts_idx" ON "auth_audit" USING btree ("org_id","ts");--> statement-breakpoint
CREATE INDEX "auth_audit_target_idx" ON "auth_audit" USING btree ("target_member_id");