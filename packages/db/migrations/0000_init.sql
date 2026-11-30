CREATE TABLE "acknowledgements" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"target_ref" text NOT NULL,
	"warning_hash" text NOT NULL,
	"reviewer_name" text NOT NULL,
	"actor_user_id" uuid,
	"note" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	CONSTRAINT "acks_kind_chk" CHECK ("acknowledgements"."target_kind" in ('product_check','readability','score','translation'))
);
--> statement-breakpoint
CREATE TABLE "ai_calls" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"owner_id" uuid NOT NULL,
	"project_id" uuid,
	"job_id" uuid,
	"purpose" text NOT NULL,
	"target_kind" text,
	"target_id" uuid,
	"attempt" jsonb,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt_sha256" text NOT NULL,
	"response_id" text,
	"usage" jsonb,
	"outcome" text NOT NULL,
	"error_code" text,
	"duration_ms" integer,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_calls_outcome_chk" CHECK ("ai_calls"."outcome" in ('ok','invalid','rate_limited','provider_error','timeout'))
);
--> statement-breakpoint
CREATE TABLE "assemblies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"selection_ids" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reset_at" timestamp with time zone,
	"reset_reason" text,
	CONSTRAINT "assemblies_id_project_uq" UNIQUE("id","project_id")
);
--> statement-breakpoint
CREATE TABLE "assembly_edits" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"assembly_id" uuid NOT NULL,
	"target" text NOT NULL,
	"field" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"actor_user_id" uuid,
	"reviewer_name" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assembly_pods" (
	"assembly_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"pod_id" text NOT NULL,
	"position" integer NOT NULL,
	"mode" text DEFAULT 'grid' NOT NULL,
	"layout" text NOT NULL,
	"overlay" jsonb,
	"free_layers" jsonb,
	"alt_text" text,
	"links" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assembly_pods_assembly_id_pod_id_pk" PRIMARY KEY("assembly_id","pod_id")
);
--> statement-breakpoint
CREATE TABLE "assembly_slots" (
	"assembly_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"slot_key" text NOT NULL,
	"kind" text NOT NULL,
	"text" text,
	"original_text" text,
	"from_variant_id" uuid,
	"image_id" uuid,
	"upload_blob_sha256" text,
	"original_image_id" uuid,
	"crop" jsonb,
	"width_pct" integer,
	"edited" boolean DEFAULT false NOT NULL,
	"policy_issues" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assembly_slots_assembly_id_slot_key_pk" PRIMARY KEY("assembly_id","slot_key"),
	CONSTRAINT "assembly_slots_kind_chk" CHECK ("assembly_slots"."kind" in ('copy','image'))
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" uuid,
	"owner_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"event" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "blobs" (
	"sha256" text PRIMARY KEY NOT NULL,
	"size" integer NOT NULL,
	"mime" text NOT NULL,
	"width" integer,
	"height" integer,
	"storage_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feedback" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"generation_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"verdict" text NOT NULL,
	"keep" text,
	"change" text,
	"avoid" text,
	"reviewer_name" text NOT NULL,
	"actor_user_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_verdict_chk" CHECK ("feedback"."verdict" in ('keep','revise','reject'))
);
--> statement-breakpoint
CREATE TABLE "final_approvals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"reviewer_name" text NOT NULL,
	"actor_user_id" uuid,
	"checks" jsonb NOT NULL,
	"acknowledgement_ids" uuid[] NOT NULL,
	"selection_ids" uuid[] NOT NULL,
	"image_hashes" jsonb NOT NULL,
	"content_hashes" jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"invalidated_at" timestamp with time zone,
	"invalidated_reason" text
);
--> statement-breakpoint
CREATE TABLE "generations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"round" integer NOT NULL,
	"status" text NOT NULL,
	"depends_on" text NOT NULL,
	"pod_version" integer NOT NULL,
	"parent_generation_id" uuid,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"diversity" jsonb,
	"rag" jsonb,
	"timing" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"archived_reason" text,
	CONSTRAINT "generations_id_project_uq" UNIQUE("id","project_id"),
	CONSTRAINT "generations_status_chk" CHECK ("generations"."status" in ('running','designed','completed','failed','waiting_retry'))
);
--> statement-breakpoint
CREATE TABLE "image_reviews" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"image_id" uuid NOT NULL,
	"image_sha256" text NOT NULL,
	"rules_version" text NOT NULL,
	"model" text,
	"status" text NOT NULL,
	"checks" jsonb,
	"summary" text,
	"ai_call_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "image_reviews_status_chk" CHECK ("image_reviews"."status" in ('pass','fail','uncertain','error'))
);
--> statement-breakpoint
CREATE TABLE "images" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"variant_id" uuid,
	"assembly_id" uuid,
	"slot_key" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"blob_sha256" text,
	"render_fingerprint" text NOT NULL,
	"prompt_text" text,
	"scene_spec" jsonb,
	"reference_set" jsonb,
	"regeneration_reason" text,
	"auto_regenerations" integer DEFAULT 0 NOT NULL,
	"ai_call_id" uuid,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	"superseded_by" uuid,
	CONSTRAINT "images_id_project_uq" UNIQUE("id","project_id"),
	CONSTRAINT "images_owner_chk" CHECK (("images"."variant_id" is null) <> ("images"."assembly_id" is null)),
	CONSTRAINT "images_status_chk" CHECK ("images"."status" in ('pending','running','done','failed','waiting_retry','stale'))
);
--> statement-breakpoint
CREATE TABLE "job_steps" (
	"job_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"step_key" text NOT NULL,
	"status" text NOT NULL,
	"result_ref" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_steps_job_id_step_key_pk" PRIMARY KEY("job_id","step_key")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"stage" text,
	"operation" text,
	"targets" jsonb,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"token" uuid DEFAULT uuidv7() NOT NULL,
	"input_fingerprint" text NOT NULL,
	"locks_project" boolean DEFAULT true NOT NULL,
	"message" text,
	"progress" jsonb,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "jobs_id_project_uq" UNIQUE("id","project_id"),
	CONSTRAINT "jobs_status_chk" CHECK ("jobs"."status" in ('queued','running','completed','failed','waiting_retry','cancelled')),
	CONSTRAINT "jobs_error_len_chk" CHECK ("jobs"."error_message" is null or char_length("jobs"."error_message") <= 400)
);
--> statement-breakpoint
CREATE TABLE "pod_renders" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"assembly_id" uuid NOT NULL,
	"pod_id" text NOT NULL,
	"locale" text NOT NULL,
	"input_hash" text NOT NULL,
	"blob_sha256" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pod_renders_uq" UNIQUE("assembly_id","pod_id","locale","input_hash")
);
--> statement-breakpoint
CREATE TABLE "pod_structure_versions" (
	"project_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"pods" jsonb NOT NULL,
	"slots" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"base_translation" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pod_structure_versions_project_id_version_pk" PRIMARY KEY("project_id","version")
);
--> statement-breakpoint
CREATE TABLE "pod_style_references" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"pod_id" text NOT NULL,
	"blob_sha256" text NOT NULL,
	"name" text NOT NULL,
	"quality_warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ordinal" integer NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "product_feature_sets" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"phase" text NOT NULL,
	"fields" jsonb NOT NULL,
	"uncertainties" text,
	"references_key" jsonb NOT NULL,
	"references_key_hash" text NOT NULL,
	"values_hash" text NOT NULL,
	"parent_id" uuid,
	"ai_call_id" uuid,
	"edited_fields" text[],
	"actor_user_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feature_sets_phase_chk" CHECK ("product_feature_sets"."phase" in ('fields','filled','confirmed'))
);
--> statement-breakpoint
CREATE TABLE "product_references" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"blob_sha256" text NOT NULL,
	"name" text NOT NULL,
	"role" text DEFAULT 'product' NOT NULL,
	"quality_warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ordinal" integer NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "product_refs_role_chk" CHECK ("product_references"."role" in ('product','color','style'))
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"key" text NOT NULL,
	"ordinal" integer NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"draft_feature_set_id" uuid,
	"confirmed_feature_set_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "products_id_project_uq" UNIQUE("id","project_id"),
	CONSTRAINT "products_project_ordinal_uq" UNIQUE("project_id","ordinal"),
	CONSTRAINT "products_project_key_uq" UNIQUE("project_id","key")
);
--> statement-breakpoint
CREATE TABLE "project_sources" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"url" text,
	"fetched_at" timestamp with time zone,
	"robots_checked_at" timestamp with time zone,
	"content_hash" text,
	"ai_call_ids" uuid[],
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"owner_id" uuid NOT NULL,
	"schema_version" integer DEFAULT 2 NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"source_locale" text NOT NULL,
	"base_locale" text NOT NULL,
	"target_locales" text[] DEFAULT '{}'::text[] NOT NULL,
	"scoring" jsonb NOT NULL,
	"image_mode" text DEFAULT 'generative' NOT NULL,
	"rag_mode" text DEFAULT 'off' NOT NULL,
	"brief" jsonb NOT NULL,
	"brief_hash" text NOT NULL,
	"current_pod_version" integer,
	"generation_feedback" text,
	"list_stage" text DEFAULT 'setup' NOT NULL,
	"list_status" text DEFAULT 'idle' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_limit_hits" (
	"bucket" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "readability_checks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"assembly_id" uuid NOT NULL,
	"pod_id" text NOT NULL,
	"locale" text NOT NULL,
	"kind" text NOT NULL,
	"input_hash" text NOT NULL,
	"warnings" jsonb NOT NULL,
	"ai_call_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "rubric_versions" (
	"rubric_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"scope" text[] NOT NULL,
	"criteria" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rubric_versions_rubric_id_version_pk" PRIMARY KEY("rubric_id","version")
);
--> statement-breakpoint
CREATE TABLE "rubrics" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"preset_key" text,
	"current_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"stage" text,
	"variant_id" uuid,
	"locale" text,
	"content_hash" text NOT NULL,
	"rubric_id" uuid NOT NULL,
	"rubric_version" integer NOT NULL,
	"rubric_content_hash" text NOT NULL,
	"model" text NOT NULL,
	"criteria" jsonb NOT NULL,
	"total" numeric(5, 2) NOT NULL,
	"ai_call_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "selections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"generation_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"depends_on" text NOT NULL,
	"variant_payload_hash" text NOT NULL,
	"auto" boolean DEFAULT false NOT NULL,
	"reviewer_name" text NOT NULL,
	"note" text NOT NULL,
	"actor_user_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "translation_confirmations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"translation_id" uuid NOT NULL,
	"locale" text NOT NULL,
	"content_hash" text NOT NULL,
	"reviewer_name" text NOT NULL,
	"actor_user_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text
);
--> statement-breakpoint
CREATE TABLE "translation_segments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"translation_id" uuid NOT NULL,
	"slot_key" text NOT NULL,
	"source_text" text NOT NULL,
	"source_hash" text NOT NULL,
	"text" text,
	"status" text NOT NULL,
	"deterministic_issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ai_issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "translation_segments_uq" UNIQUE("translation_id","slot_key")
);
--> statement-breakpoint
CREATE TABLE "translations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"assembly_id" uuid NOT NULL,
	"locale" text NOT NULL,
	"status" text NOT NULL,
	"ai_fix_rounds" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "translations_id_project_uq" UNIQUE("id","project_id")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"nickname" text NOT NULL,
	"nickname_key" text NOT NULL,
	"legacy_email" text,
	"password_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_nickname_key_unique" UNIQUE("nickname_key"),
	CONSTRAINT "users_legacy_email_unique" UNIQUE("legacy_email")
);
--> statement-breakpoint
CREATE TABLE "variants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"title" text NOT NULL,
	"strategy" text NOT NULL,
	"reason" text NOT NULL,
	"payload" jsonb NOT NULL,
	"payload_hash" text NOT NULL,
	"edited_from_id" uuid,
	"edited_slots" text[],
	"ai_call_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"replaced_at" timestamp with time zone,
	CONSTRAINT "variants_id_project_uq" UNIQUE("id","project_id")
);
--> statement-breakpoint
ALTER TABLE "acknowledgements" ADD CONSTRAINT "acknowledgements_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assemblies" ADD CONSTRAINT "assemblies_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assembly_edits" ADD CONSTRAINT "assembly_edits_assembly_id_project_id_assemblies_id_project_id_fk" FOREIGN KEY ("assembly_id","project_id") REFERENCES "public"."assemblies"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assembly_pods" ADD CONSTRAINT "assembly_pods_assembly_id_project_id_assemblies_id_project_id_fk" FOREIGN KEY ("assembly_id","project_id") REFERENCES "public"."assemblies"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assembly_slots" ADD CONSTRAINT "assembly_slots_upload_blob_sha256_blobs_sha256_fk" FOREIGN KEY ("upload_blob_sha256") REFERENCES "public"."blobs"("sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assembly_slots" ADD CONSTRAINT "assembly_slots_assembly_id_project_id_assemblies_id_project_id_fk" FOREIGN KEY ("assembly_id","project_id") REFERENCES "public"."assemblies"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_variant_id_project_id_variants_id_project_id_fk" FOREIGN KEY ("variant_id","project_id") REFERENCES "public"."variants"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "final_approvals" ADD CONSTRAINT "final_approvals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generations" ADD CONSTRAINT "generations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_reviews" ADD CONSTRAINT "image_reviews_image_id_project_id_images_id_project_id_fk" FOREIGN KEY ("image_id","project_id") REFERENCES "public"."images"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_blob_sha256_blobs_sha256_fk" FOREIGN KEY ("blob_sha256") REFERENCES "public"."blobs"("sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_variant_id_project_id_variants_id_project_id_fk" FOREIGN KEY ("variant_id","project_id") REFERENCES "public"."variants"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_assembly_id_project_id_assemblies_id_project_id_fk" FOREIGN KEY ("assembly_id","project_id") REFERENCES "public"."assemblies"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_steps" ADD CONSTRAINT "job_steps_job_id_project_id_jobs_id_project_id_fk" FOREIGN KEY ("job_id","project_id") REFERENCES "public"."jobs"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pod_renders" ADD CONSTRAINT "pod_renders_blob_sha256_blobs_sha256_fk" FOREIGN KEY ("blob_sha256") REFERENCES "public"."blobs"("sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pod_renders" ADD CONSTRAINT "pod_renders_assembly_id_project_id_assemblies_id_project_id_fk" FOREIGN KEY ("assembly_id","project_id") REFERENCES "public"."assemblies"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pod_structure_versions" ADD CONSTRAINT "pod_structure_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pod_style_references" ADD CONSTRAINT "pod_style_references_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pod_style_references" ADD CONSTRAINT "pod_style_references_blob_sha256_blobs_sha256_fk" FOREIGN KEY ("blob_sha256") REFERENCES "public"."blobs"("sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_feature_sets" ADD CONSTRAINT "product_feature_sets_product_id_project_id_products_id_project_id_fk" FOREIGN KEY ("product_id","project_id") REFERENCES "public"."products"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_references" ADD CONSTRAINT "product_references_blob_sha256_blobs_sha256_fk" FOREIGN KEY ("blob_sha256") REFERENCES "public"."blobs"("sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_references" ADD CONSTRAINT "product_references_product_id_project_id_products_id_project_id_fk" FOREIGN KEY ("product_id","project_id") REFERENCES "public"."products"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_sources" ADD CONSTRAINT "project_sources_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "readability_checks" ADD CONSTRAINT "readability_checks_assembly_id_project_id_assemblies_id_project_id_fk" FOREIGN KEY ("assembly_id","project_id") REFERENCES "public"."assemblies"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rubric_versions" ADD CONSTRAINT "rubric_versions_rubric_id_rubrics_id_fk" FOREIGN KEY ("rubric_id") REFERENCES "public"."rubrics"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rubrics" ADD CONSTRAINT "rubrics_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_rubric_id_rubric_version_rubric_versions_rubric_id_version_fk" FOREIGN KEY ("rubric_id","rubric_version") REFERENCES "public"."rubric_versions"("rubric_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "selections" ADD CONSTRAINT "selections_generation_id_project_id_generations_id_project_id_fk" FOREIGN KEY ("generation_id","project_id") REFERENCES "public"."generations"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "selections" ADD CONSTRAINT "selections_variant_id_project_id_variants_id_project_id_fk" FOREIGN KEY ("variant_id","project_id") REFERENCES "public"."variants"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_confirmations" ADD CONSTRAINT "translation_confirmations_translation_id_project_id_translations_id_project_id_fk" FOREIGN KEY ("translation_id","project_id") REFERENCES "public"."translations"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_segments" ADD CONSTRAINT "translation_segments_translation_id_project_id_translations_id_project_id_fk" FOREIGN KEY ("translation_id","project_id") REFERENCES "public"."translations"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translations" ADD CONSTRAINT "translations_assembly_id_project_id_assemblies_id_project_id_fk" FOREIGN KEY ("assembly_id","project_id") REFERENCES "public"."assemblies"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "variants" ADD CONSTRAINT "variants_generation_id_project_id_generations_id_project_id_fk" FOREIGN KEY ("generation_id","project_id") REFERENCES "public"."generations"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "acks_target_idx" ON "acknowledgements" USING btree ("project_id","target_kind","target_ref");--> statement-breakpoint
CREATE INDEX "ai_calls_project_idx" ON "ai_calls" USING btree ("project_id","at");--> statement-breakpoint
CREATE INDEX "ai_calls_target_idx" ON "ai_calls" USING btree ("target_kind","target_id");--> statement-breakpoint
CREATE INDEX "ai_calls_owner_idx" ON "ai_calls" USING btree ("owner_id","at");--> statement-breakpoint
CREATE INDEX "ai_calls_response_idx" ON "ai_calls" USING btree ("response_id");--> statement-breakpoint
CREATE UNIQUE INDEX "assemblies_current_uq" ON "assemblies" USING btree ("project_id") WHERE "assemblies"."reset_at" is null;--> statement-breakpoint
CREATE INDEX "assembly_edits_idx" ON "assembly_edits" USING btree ("assembly_id","at");--> statement-breakpoint
CREATE INDEX "audit_project_idx" ON "audit_events" USING btree ("project_id","id");--> statement-breakpoint
CREATE INDEX "audit_project_event_idx" ON "audit_events" USING btree ("project_id","event","id");--> statement-breakpoint
CREATE INDEX "feedback_variant_idx" ON "feedback" USING btree ("generation_id","variant_id","at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "final_approvals_current_uq" ON "final_approvals" USING btree ("project_id") WHERE "final_approvals"."invalidated_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "generations_current_uq" ON "generations" USING btree ("project_id","stage") WHERE "generations"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "generations_round_idx" ON "generations" USING btree ("project_id","stage","round");--> statement-breakpoint
CREATE UNIQUE INDEX "image_reviews_current_uq" ON "image_reviews" USING btree ("image_id") WHERE "image_reviews"."superseded_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "images_variant_current_uq" ON "images" USING btree ("variant_id","slot_key") WHERE "images"."superseded_at" is null and "images"."variant_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "images_assembly_current_uq" ON "images" USING btree ("assembly_id","slot_key") WHERE "images"."superseded_at" is null and "images"."assembly_id" is not null;--> statement-breakpoint
CREATE INDEX "images_project_status_idx" ON "images" USING btree ("project_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_active_locking_uq" ON "jobs" USING btree ("project_id") WHERE "jobs"."status" in ('queued','running') and "jobs"."locks_project";--> statement-breakpoint
CREATE INDEX "jobs_queue_idx" ON "jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE INDEX "jobs_project_idx" ON "jobs" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "pod_style_refs_active_uq" ON "pod_style_references" USING btree ("project_id","pod_id","blob_sha256") WHERE "pod_style_references"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "feature_sets_product_idx" ON "product_feature_sets" USING btree ("product_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "product_refs_active_uq" ON "product_references" USING btree ("product_id","blob_sha256") WHERE "product_references"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "projects_owner_updated_idx" ON "projects" USING btree ("owner_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "rate_limit_bucket_idx" ON "rate_limit_hits" USING btree ("bucket","at");--> statement-breakpoint
CREATE UNIQUE INDEX "readability_current_uq" ON "readability_checks" USING btree ("assembly_id","pod_id","locale","kind") WHERE "readability_checks"."superseded_at" is null;--> statement-breakpoint
CREATE INDEX "rubrics_owner_idx" ON "rubrics" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "scores_target_idx" ON "scores" USING btree ("project_id","target_kind","variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "selections_current_uq" ON "selections" USING btree ("project_id","stage") WHERE "selections"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "translation_confirmations_current_uq" ON "translation_confirmations" USING btree ("translation_id") WHERE "translation_confirmations"."revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "translations_current_uq" ON "translations" USING btree ("project_id","locale") WHERE "translations"."archived_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "variants_current_uq" ON "variants" USING btree ("generation_id","position") WHERE "variants"."replaced_at" is null;