ALTER TABLE "legal_documents" DROP CONSTRAINT "legal_documents_published_recorded";--> statement-breakpoint
ALTER TABLE "legal_documents" ADD COLUMN "change_note" text;--> statement-breakpoint
CREATE UNIQUE INDEX "legal_documents_one_draft" ON "legal_documents" USING btree ("type") WHERE "legal_documents"."status" = 'draft';--> statement-breakpoint
ALTER TABLE "legal_documents" ADD CONSTRAINT "legal_documents_published_recorded" CHECK ("legal_documents"."status" <> 'published' or "legal_documents"."effective_at" is not null);