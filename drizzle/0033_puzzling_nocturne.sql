ALTER TYPE "public"."communication_status" ADD VALUE 'cancelled' BEFORE 'queued';--> statement-breakpoint
ALTER TYPE "public"."outbox_status" ADD VALUE 'cancelled' BEFORE 'pending';--> statement-breakpoint
CREATE TABLE "replacement_delivery_contact_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"resolution_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"encrypted_contact" text NOT NULL,
	"key_version" varchar(40) NOT NULL,
	"encrypted_reason" text NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "replacement_contact_revision_chk" CHECK ("replacement_delivery_contact_revisions"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "replacement_shipment_import_rows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"import_id" uuid NOT NULL,
	"row_number" integer NOT NULL,
	"encrypted_input" text NOT NULL,
	"key_version" varchar(40) NOT NULL,
	"expected_version" integer,
	"manifest_digest" varchar(64),
	"outcome" varchar(24),
	"error_code" varchar(80),
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "replacement_import_row_number_chk" CHECK ("replacement_shipment_import_rows"."row_number" > 0),
	CONSTRAINT "replacement_import_row_outcome_chk" CHECK ("replacement_shipment_import_rows"."outcome" is null or "replacement_shipment_import_rows"."outcome" in ('recorded', 'unchanged', 'validation_error', 'conflict', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "replacement_shipment_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"file_hash" varchar(64) NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"status" varchar(24) DEFAULT 'preview' NOT NULL,
	"idempotency_key_hash" varchar(64),
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone,
	CONSTRAINT "replacement_import_status_chk" CHECK ("replacement_shipment_imports"."status" in ('preview', 'queued', 'processing', 'completed'))
);
--> statement-breakpoint
CREATE TABLE "shipping_carriers" (
	"code" varchar(40) PRIMARY KEY NOT NULL,
	"name" varchar(160) NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"official_hosts" jsonb NOT NULL,
	"tracking_url_template" text,
	"tracking_homepage_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shipping_carriers_code_chk" CHECK ("shipping_carriers"."code" ~ '^[a-z0-9][a-z0-9_-]{0,39}$')
);
--> statement-breakpoint
ALTER TABLE "campaign_versions" ADD COLUMN "replacement_fulfillment_policy" jsonb;--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD COLUMN "replacement_policy" jsonb;--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD COLUMN "workflow_version" varchar(40);--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD COLUMN "replacement_items" jsonb;--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD COLUMN "delivery_contact_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD COLUMN "carrier_code" varchar(40);--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD COLUMN "carrier_name" varchar(160);--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD COLUMN "shipment_id" uuid;--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD COLUMN "shipment_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "replacement_delivery_contact_revisions" ADD CONSTRAINT "replacement_delivery_contact_revisions_resolution_id_case_resolutions_id_fk" FOREIGN KEY ("resolution_id") REFERENCES "public"."case_resolutions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "replacement_delivery_contact_revisions" ADD CONSTRAINT "replacement_delivery_contact_revisions_actor_user_id_staff_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "replacement_shipment_import_rows" ADD CONSTRAINT "replacement_shipment_import_rows_import_id_replacement_shipment_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."replacement_shipment_imports"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "replacement_shipment_imports" ADD CONSTRAINT "replacement_shipment_imports_actor_user_id_staff_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "replacement_contact_revision_uidx" ON "replacement_delivery_contact_revisions" USING btree ("resolution_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "replacement_import_row_uidx" ON "replacement_shipment_import_rows" USING btree ("import_id","row_number");--> statement-breakpoint
CREATE INDEX "replacement_import_row_pending_idx" ON "replacement_shipment_import_rows" USING btree ("import_id","outcome","lease_until");--> statement-breakpoint
CREATE UNIQUE INDEX "replacement_import_idempotency_uidx" ON "replacement_shipment_imports" USING btree ("actor_user_id","idempotency_key_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "case_resolutions_carrier_tracking_uidx" ON "case_resolutions" USING btree ("carrier_code","tracking_number") WHERE "case_resolutions"."workflow_version" = 'no_return_v1' and "case_resolutions"."shipment_id" is not null;--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD CONSTRAINT "case_resolutions_workflow_chk" CHECK ("case_resolutions"."workflow_version" is null or "case_resolutions"."workflow_version" = 'no_return_v1');--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD CONSTRAINT "case_resolutions_shipment_revision_chk" CHECK ("case_resolutions"."shipment_revision" >= 0);--> statement-breakpoint
ALTER TABLE "case_resolutions" ADD CONSTRAINT "case_resolutions_no_return_completion_chk" CHECK ("case_resolutions"."workflow_version" is distinct from 'no_return_v1' or "case_resolutions"."approved_type" is distinct from 'replacement' or "case_resolutions"."status" <> 'externally_completed' or ("case_resolutions"."shipment_id" is not null and "case_resolutions"."carrier_code" is not null and "case_resolutions"."carrier_name" is not null and "case_resolutions"."tracking_number" is not null and "case_resolutions"."shipped_at" is not null and "case_resolutions"."shipment_revision" > 0 and "case_resolutions"."replacement_items" is not null and jsonb_array_length("case_resolutions"."replacement_items") > 0));