CREATE TABLE "fx_rates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"currency" text NOT NULL,
	"date" text NOT NULL,
	"rate_date" text NOT NULL,
	"rate" numeric NOT NULL,
	"source" text NOT NULL,
	"fetched_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "original_currency" text;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "original_amount" numeric;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "fx_rate" numeric;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "fx_rate_date" text;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "fx_rate_source" text;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_fx_rates_currency_date" ON "fx_rates" USING btree ("currency","date");