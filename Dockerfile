# CRM Variation Studio v2 컨테이너 이미지(서버·워커·마이그레이션 공용).
# 빌드: docker build --build-arg BASE_PATH=/studio -t crm-studio .
# 실행: docker compose -f docker-compose.prod.yml up -d
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /app

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/domain/package.json packages/domain/
COPY packages/email/package.json packages/email/
COPY packages/db/package.json packages/db/
COPY packages/app/package.json packages/app/
COPY apps/server/package.json apps/server/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile

FROM deps AS web
# 하위 경로 배포 접두는 웹 빌드에 들어갑니다(서버의 BASE_PATH와 같아야 함).
ARG BASE_PATH=""
ENV BASE_PATH=${BASE_PATH}
COPY . .
RUN pnpm --filter @crm/web build

FROM deps AS runtime
# 자유 배치 렌더링·가독성 캡처·URL 수집용 Chromium(헤드리스). 실행 사용자(node)도 찾도록
# 사용자 홈(~/.cache)이 아닌 고정 경로에 설치합니다.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN pnpm --filter @crm/app exec playwright install --with-deps chromium && rm -rf /var/lib/apt/lists/*
COPY . .
COPY --from=web /app/apps/web/dist /app/apps/web/dist
ENV NODE_ENV=production PORT=8787 WEB_DIST=apps/web/dist BLOB_DIR=/data/blobs
RUN mkdir -p /data/blobs && chown -R node:node /data /app
USER node
EXPOSE 8787
# 기본은 API + 웹 서버. 워커는 command를 "worker", 마이그레이션은 "migrate"로 바꿔 실행합니다.
ENTRYPOINT ["/app/docker/entrypoint.sh"]
CMD ["server"]
