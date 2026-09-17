ALTER TABLE "offramps" ADD COLUMN "network_fee_paid" numeric(78, 0);--> statement-breakpoint
ALTER TABLE "onramps" ADD COLUMN "network_fee_paid" numeric(78, 0);