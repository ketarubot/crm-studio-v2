#!/bin/sh
# 운영용 역할 생성. 비밀번호는 환경 변수로만 받습니다(파일에 남기지 않음).
# crm_owner: 테이블 소유·마이그레이션 / crm_app: 앱 실행(감사 로그 수정·삭제 권한 없음)
set -e
: "${CRM_OWNER_PASSWORD:?CRM_OWNER_PASSWORD가 필요합니다}"
: "${CRM_APP_PASSWORD:?CRM_APP_PASSWORD가 필요합니다}"
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -v owner_pw="$CRM_OWNER_PASSWORD" -v app_pw="$CRM_APP_PASSWORD" <<'SQL'
CREATE ROLE crm_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE crm_app LOGIN PASSWORD :'app_pw';
GRANT ALL ON DATABASE crm TO crm_owner;
GRANT CONNECT ON DATABASE crm TO crm_app;
ALTER SCHEMA public OWNER TO crm_owner;
GRANT USAGE ON SCHEMA public TO crm_app;
SQL
