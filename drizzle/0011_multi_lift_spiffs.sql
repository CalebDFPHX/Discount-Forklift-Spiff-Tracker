CREATE TABLE "submission_lifts" (
	"id" varchar(64) PRIMARY KEY NOT NULL,
	"submission_id" varchar(64) NOT NULL,
	"lift_name" varchar(255) NOT NULL,
	"serial_suffix" varchar(4) NOT NULL,
	"display_order" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "lift_id" varchar(64);--> statement-breakpoint
ALTER TABLE "spiffs" ADD COLUMN "is_multi_lift" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "submission_lifts" ADD CONSTRAINT "submission_lifts_submission_id_spiff_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."spiff_submissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_submission_lifts_submission" ON "submission_lifts" USING btree ("submission_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_submission_lifts_order" ON "submission_lifts" USING btree ("submission_id","display_order");--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_lift_id_submission_lifts_id_fk" FOREIGN KEY ("lift_id") REFERENCES "public"."submission_lifts"("id") ON DELETE set null ON UPDATE no action;