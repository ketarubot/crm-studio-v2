-- rag_documents: 닫힘 1회(retired_at만 한 번), 앱 역할 권한
CREATE TRIGGER rag_documents_close_once BEFORE UPDATE OR DELETE ON rag_documents FOR EACH ROW EXECUTE FUNCTION crm_close_once('retired_at');
--> statement-breakpoint
CREATE TRIGGER rag_documents_no_truncate BEFORE TRUNCATE ON rag_documents FOR EACH STATEMENT EXECUTE FUNCTION crm_forbid_change();
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    GRANT SELECT, INSERT, UPDATE ON rag_documents TO crm_app;
  END IF;
END $$;
