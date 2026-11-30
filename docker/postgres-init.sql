-- 개발용 역할. 운영에서는 비밀번호를 바꾸세요.
-- crm_owner: 테이블 소유·마이그레이션 / crm_app: 앱 실행(감사 로그 수정·삭제 권한 없음)
CREATE ROLE crm_owner LOGIN PASSWORD 'crm_owner_dev';
CREATE ROLE crm_app LOGIN PASSWORD 'crm_app_dev';
GRANT ALL ON DATABASE crm TO crm_owner;
GRANT CONNECT ON DATABASE crm TO crm_app;
ALTER SCHEMA public OWNER TO crm_owner;
GRANT USAGE ON SCHEMA public TO crm_app;
-- 테스트용 DB
CREATE DATABASE crm_test OWNER crm_owner;
GRANT CONNECT ON DATABASE crm_test TO crm_app;
\connect crm_test
ALTER SCHEMA public OWNER TO crm_owner;
GRANT USAGE ON SCHEMA public TO crm_app;
