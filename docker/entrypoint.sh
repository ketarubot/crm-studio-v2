#!/bin/sh
# 컨테이너 역할: server(API + 웹) | worker(작업 큐) | migrate(마이그레이션 1회)
set -e
cd /app
case "$1" in
  server) exec node --import tsx apps/server/src/main.ts ;;
  worker) exec node --import tsx apps/worker/src/main.ts ;;
  migrate) exec node --import tsx packages/db/src/migrate-cli.ts ;;
  *) exec "$@" ;;
esac
