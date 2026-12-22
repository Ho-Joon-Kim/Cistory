CREATE TABLE "ai_model_state" (
	"workload" text PRIMARY KEY NOT NULL,
	"model" text NOT NULL,
	"thinking_off" text,
	"previous_model" text,
	"switched_at" timestamp,
	"checked_at" timestamp NOT NULL,
	"rejected_model" text,
	"last_error" text
);
