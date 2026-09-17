CREATE TYPE "public"."account_type" AS ENUM('retail', 'business');--> statement-breakpoint
CREATE TYPE "public"."offramp_status" AS ENUM('created', 'awaiting_transfer', 'transfer_detected', 'burn_pending', 'burned', 'payout_sent', 'burn_failed', 'expired');--> statement-breakpoint
CREATE TYPE "public"."onramp_status" AS ENUM('created', 'payment_authorized', 'mint_pending', 'minted', 'payment_failed', 'mint_failed', 'expired');--> statement-breakpoint
CREATE TYPE "public"."token_event_kind" AS ENUM('transfer', 'mint', 'burn');--> statement-breakpoint
CREATE TABLE "indexer_cursor" (
	"id" text PRIMARY KEY NOT NULL,
	"last_block" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kv_entries" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "offramps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"usd_cents" integer NOT NULL,
	"status" "offramp_status" DEFAULT 'created' NOT NULL,
	"deposit_tx_hash" text,
	"burn_tx_hash" text,
	"valid_before" timestamp with time zone,
	"payout_ref" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "onramps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"usd_cents" integer NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"status" "onramp_status" DEFAULT 'created' NOT NULL,
	"payment_ref" text,
	"tx_hash" text,
	"valid_before" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reserve_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"delta_cents" integer NOT NULL,
	"reason" text NOT NULL,
	"onramp_id" uuid,
	"offramp_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "token_events" (
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"block_time" timestamp with time zone NOT NULL,
	"kind" "token_event_kind" NOT NULL,
	"from_address" text NOT NULL,
	"to_address" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"memo" text,
	"intent_id" uuid,
	CONSTRAINT "token_events_tx_hash_log_index_pk" PRIMARY KEY("tx_hash","log_index")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"address" text NOT NULL,
	"account_type" "account_type" NOT NULL,
	"display_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "offramps" ADD CONSTRAINT "offramps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onramps" ADD CONSTRAINT "onramps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reserve_entries" ADD CONSTRAINT "reserve_entries_onramp_id_onramps_id_fk" FOREIGN KEY ("onramp_id") REFERENCES "public"."onramps"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reserve_entries" ADD CONSTRAINT "reserve_entries_offramp_id_offramps_id_fk" FOREIGN KEY ("offramp_id") REFERENCES "public"."offramps"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "kv_expires_idx" ON "kv_entries" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "offramps_status_idx" ON "offramps" USING btree ("status");--> statement-breakpoint
CREATE INDEX "offramps_user_idx" ON "offramps" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "onramps_status_idx" ON "onramps" USING btree ("status");--> statement-breakpoint
CREATE INDEX "onramps_user_idx" ON "onramps" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reserve_onramp_idx" ON "reserve_entries" USING btree ("onramp_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reserve_offramp_idx" ON "reserve_entries" USING btree ("offramp_id");--> statement-breakpoint
CREATE INDEX "token_events_block_idx" ON "token_events" USING btree ("block_number");--> statement-breakpoint
CREATE INDEX "token_events_from_idx" ON "token_events" USING btree ("from_address");--> statement-breakpoint
CREATE INDEX "token_events_to_idx" ON "token_events" USING btree ("to_address");--> statement-breakpoint
CREATE INDEX "token_events_intent_idx" ON "token_events" USING btree ("intent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_address_idx" ON "users" USING btree ("address");