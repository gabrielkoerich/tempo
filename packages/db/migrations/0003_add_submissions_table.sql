CREATE TABLE "submissions" (
	"tx_hash" text PRIMARY KEY NOT NULL,
	"from_address" text,
	"method" text NOT NULL,
	"sponsored" boolean DEFAULT false NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "submissions_from_idx" ON "submissions" USING btree ("from_address");