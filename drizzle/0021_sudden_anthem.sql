CREATE TABLE "lookup_failures" (
	"code" text PRIMARY KEY NOT NULL,
	"failures" integer NOT NULL,
	"window_started_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lookup_failures_positive" CHECK ("lookup_failures"."failures" > 0)
);
--> statement-breakpoint
CREATE INDEX "lookup_failures_window_idx" ON "lookup_failures" USING btree ("window_started_at");