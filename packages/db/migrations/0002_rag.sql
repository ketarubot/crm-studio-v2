CREATE TABLE "rag_documents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"owner_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"stage" text NOT NULL,
	"locale" text NOT NULL,
	"persona" text,
	"source_ref" text NOT NULL,
	"content" text NOT NULL,
	"content_hash" text NOT NULL,
	"embedding" jsonb,
	"model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "rag_kind_chk" CHECK ("rag_documents"."kind" in ('approved','caution'))
);
--> statement-breakpoint
ALTER TABLE "rag_documents" ADD CONSTRAINT "rag_documents_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rag_documents" ADD CONSTRAINT "rag_documents_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rag_owner_idx" ON "rag_documents" USING btree ("owner_id","stage","locale");--> statement-breakpoint
CREATE UNIQUE INDEX "rag_active_uq" ON "rag_documents" USING btree ("owner_id","source_ref","content_hash") WHERE "rag_documents"."retired_at" is null;