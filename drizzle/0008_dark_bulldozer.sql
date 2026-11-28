ALTER TABLE "quote_requests" ADD COLUMN "children" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "quote_requests" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "quote_requests" ADD CONSTRAINT "quote_requests_children_range" CHECK ("quote_requests"."children" >= 0 and "quote_requests"."children" < "quote_requests"."participants");