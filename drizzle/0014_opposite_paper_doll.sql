CREATE TABLE "post_topics" (
	"post_id" uuid NOT NULL,
	"topic_id" uuid NOT NULL,
	"position" smallint DEFAULT 0 NOT NULL,
	CONSTRAINT "post_topics_post_id_topic_id_pk" PRIMARY KEY("post_id","topic_id")
);
--> statement-breakpoint
CREATE TABLE "post_trips" (
	"post_id" uuid NOT NULL,
	"trip_id" uuid NOT NULL,
	"position" smallint DEFAULT 0 NOT NULL,
	CONSTRAINT "post_trips_post_id_trip_id_pk" PRIMARY KEY("post_id","trip_id")
);
--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "title_em" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "cover_caption" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "author_name" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "destination_id" uuid;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "featured" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "post_topics" ADD CONSTRAINT "post_topics_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_topics" ADD CONSTRAINT "post_topics_topic_id_topics_id_fk" FOREIGN KEY ("topic_id") REFERENCES "public"."topics"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_trips" ADD CONSTRAINT "post_trips_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_trips" ADD CONSTRAINT "post_trips_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_destination_id_destinations_id_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."destinations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "posts_one_featured" ON "posts" USING btree ("featured") WHERE "posts"."featured" and "posts"."deleted_at" is null;