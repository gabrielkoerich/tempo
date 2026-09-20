-- Surplus that has been sent back.
--
-- Funding a redemption twice leaves tokens at the issuer with no intent left to
-- settle them. Returning them is a chain transfer from the issuer to the wallet
-- that sent the surplus, and the reconciler has to know it happened, or it
-- keeps reporting an arrival that has already been made right.
--
-- Keyed on the arrival, because that is what the check counts. Durable rather
-- than derived: `index:replay --reset` rebuilds token_events from the chain and
-- would lose a record kept there.
CREATE TABLE "offramp_returns" (
	"deposit_tx_hash" text PRIMARY KEY NOT NULL,
	"offramp_id" uuid NOT NULL,
	"to_address" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"return_tx_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "offramp_returns" ADD CONSTRAINT "offramp_returns_offramp_id_offramps_id_fk" FOREIGN KEY ("offramp_id") REFERENCES "public"."offramps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "offramp_returns_offramp_idx" ON "offramp_returns" USING btree ("offramp_id");