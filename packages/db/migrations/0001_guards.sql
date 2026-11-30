-- 추가만 하는 테이블, "닫힘 1회" 테이블, 앱 역할 권한.
-- docs/01-data-model.md §2.9 참고.

CREATE OR REPLACE FUNCTION crm_forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '추가만 가능한 테이블입니다: % (%)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'P0001';
END $$;
--> statement-breakpoint

-- TG_ARGV[0] = 닫힘 열, 나머지 = 닫힘과 함께 채울 수 있는 열(사유 등)
CREATE OR REPLACE FUNCTION crm_close_once() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  col text := TG_ARGV[0];
  allowed text[] := TG_ARGV[1:TG_NARGS - 1];
  o jsonb;
  n jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '삭제할 수 없는 기록입니다: %', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  o := to_jsonb(OLD);
  n := to_jsonb(NEW);
  IF o ->> col IS NOT NULL THEN
    RAISE EXCEPTION '이미 닫힌 기록은 바꿀 수 없습니다: %.%', TG_TABLE_NAME, col USING ERRCODE = 'P0001';
  END IF;
  IF (o - col - allowed) IS DISTINCT FROM (n - col - allowed) THEN
    RAISE EXCEPTION '% 외의 열은 바꿀 수 없습니다: %', col, TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- 열려 있는 동안은 상태를 바꿀 수 있지만, 닫힌(보관된) 행은 얼립니다.
CREATE OR REPLACE FUNCTION crm_freeze_closed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  col text := TG_ARGV[0];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '삭제할 수 없는 기록입니다: %', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  IF to_jsonb(OLD) ->> col IS NOT NULL THEN
    RAISE EXCEPTION '보관된 기록은 바꿀 수 없습니다: %', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

DO $$
DECLARE
  t text;
  append_only text[] := ARRAY['audit_events','ai_calls','feedback','scores','rubric_versions','assembly_edits',
    'pod_structure_versions','product_feature_sets','project_sources','pod_renders','job_steps'];
BEGIN
  FOREACH t IN ARRAY append_only LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION crm_forbid_change()', t || '_append_only', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION crm_forbid_change()', t || '_no_truncate', t);
  END LOOP;
END $$;
--> statement-breakpoint

DO $$
DECLARE
  spec text[];
  specs text[][] := ARRAY[
    ARRAY['variants', 'replaced_at', ''],
    ARRAY['selections', 'revoked_at', 'revoked_reason'],
    ARRAY['acknowledgements', 'revoked_at', 'revoked_reason'],
    ARRAY['final_approvals', 'invalidated_at', 'invalidated_reason'],
    ARRAY['translation_confirmations', 'revoked_at', 'revoked_reason'],
    ARRAY['product_references', 'removed_at', ''],
    ARRAY['pod_style_references', 'removed_at', ''],
    ARRAY['image_reviews', 'superseded_at', ''],
    ARRAY['readability_checks', 'superseded_at', ''],
    ARRAY['assemblies', 'reset_at', 'reset_reason']
  ];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    IF spec[3] = '' THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION crm_close_once(%L)',
        spec[1] || '_close_once', spec[1], spec[2]);
    ELSE
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION crm_close_once(%L, %L)',
        spec[1] || '_close_once', spec[1], spec[2], spec[3]);
    END IF;
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION crm_forbid_change()', spec[1] || '_no_truncate', spec[1]);
  END LOOP;
END $$;
--> statement-breakpoint

DO $$
DECLARE
  spec text[];
  specs text[][] := ARRAY[
    ARRAY['generations', 'archived_at'],
    ARRAY['images', 'superseded_at'],
    ARRAY['translations', 'archived_at']
  ];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION crm_freeze_closed(%L)',
      spec[1] || '_freeze_closed', spec[1], spec[2]);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION crm_forbid_change()', spec[1] || '_no_truncate', spec[1]);
  END LOOP;
END $$;
--> statement-breakpoint

-- 앱 역할: 기본은 읽기·추가·수정. 삭제는 세션과 레이트 리밋 기록만.
-- 추가만 하는 테이블은 UPDATE도 회수(트리거와 이중 방어).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    GRANT USAGE ON SCHEMA public TO crm_app;
    GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO crm_app;
    GRANT DELETE ON sessions, rate_limit_hits TO crm_app;
    REVOKE UPDATE ON audit_events, ai_calls, feedback, scores, rubric_versions, assembly_edits,
      pod_structure_versions, product_feature_sets, project_sources, pod_renders, job_steps FROM crm_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO crm_app;
  END IF;
END $$;
