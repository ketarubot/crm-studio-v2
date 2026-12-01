CREATE TABLE "source_collections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"owner_id" uuid NOT NULL,
	"url" text NOT NULL,
	"final_url" text NOT NULL,
	"title" text NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"robots_checked_at" timestamp with time zone NOT NULL,
	"content_hash" text NOT NULL,
	"draft" jsonb NOT NULL,
	"image_candidates" jsonb NOT NULL,
	"ai_call_ids" uuid[] NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_sources" ADD COLUMN "collection_id" uuid;--> statement-breakpoint
ALTER TABLE "source_collections" ADD CONSTRAINT "source_collections_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "source_collections_owner_idx" ON "source_collections" USING btree ("owner_id","at");--> statement-breakpoint
ALTER TABLE "project_sources" ADD CONSTRAINT "project_sources_collection_id_source_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."source_collections"("id") ON DELETE no action ON UPDATE no action;