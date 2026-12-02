ALTER TABLE "bookings" ADD COLUMN "balance_due_date" date;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "balance_reminded_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "bookings_balance_due_idx" ON "bookings" USING btree ("balance_due_date") WHERE "bookings"."balance_status" in ('due', 'overdue');