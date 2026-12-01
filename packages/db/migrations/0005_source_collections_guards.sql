-- source_collections: 추가만(수정·삭제·비우기 금지), 앱 역할은 조회·추가만
CREATE TRIGGER source_collections_append_only BEFORE UPDATE OR DELETE ON source_collections FOR EACH ROW EXECUTE FUNCTION crm_forbid_change();
--> statement-breakpoint
CREATE TRIGGER source_collections_no_truncate BEFORE TRUNCATE ON source_collections FOR EACH STATEMENT EXECUTE FUNCTION crm_forbid_change();
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    GRANT SELECT, INSERT ON source_collections TO crm_app;
  END IF;
END $$;
