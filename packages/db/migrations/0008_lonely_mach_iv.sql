CREATE TYPE "public"."payment_method" AS ENUM('card', 'ach');--> statement-breakpoint
ALTER TABLE "offramps" ADD COLUMN "payout_token" text;--> statement-breakpoint
ALTER TABLE "offramps" ADD COLUMN "payout_last4" text;--> statement-breakpoint
ALTER TABLE "onramps" ADD COLUMN "method" "payment_method" DEFAULT 'card' NOT NULL;