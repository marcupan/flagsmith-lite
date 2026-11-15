CREATE TABLE IF NOT EXISTS "campaigns" (
	"id" serial PRIMARY KEY NOT NULL,
	"flag_key" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"enable_at" timestamp with time zone,
	"disable_at" timestamp with time zone,
	"target_rollout_percentage" integer,
	"executed_enable_at" timestamp with time zone,
	"executed_disable_at" timestamp with time zone,
	"last_error" text,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

DO $$ BEGIN
 ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_flag_key_flags_key_fk" FOREIGN KEY ("flag_key") REFERENCES "flags"("key") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;

CREATE INDEX IF NOT EXISTS "idx_campaigns_flag_key" ON "campaigns" ("flag_key");
CREATE INDEX IF NOT EXISTS "idx_campaigns_status" ON "campaigns" ("status");
