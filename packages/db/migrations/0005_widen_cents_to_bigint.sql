ALTER TABLE "offramps" ALTER COLUMN "usd_cents" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "onramps" ALTER COLUMN "usd_cents" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "reserve_entries" ALTER COLUMN "delta_cents" SET DATA TYPE bigint;