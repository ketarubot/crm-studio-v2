# CRM Variation Studio v2

삼성 이메일 CRM을 **단계별로 AI가 후보를 만들고 사람이 하나를 골라야 다음 단계로 넘어가는** 검수형 제작 도구.

- 유일한 요구사항 기준: `../crm-studio/docs/00-rebuild-requirements.md` (이하 00 문서). `../crm-studio`의 코드·CLAUDE.md, docs/10·11은 참고하지 않는다.
- 데이터 모델: [docs/01-data-model.md](docs/01-data-model.md) (승인됨). 스키마를 바꾸면 이 문서도 함께 고친다.
- 앱 UI 문구, 오류 메시지, 문서는 **한국어**. 코드 식별자는 영어.
- 실제 제약은 이메일 클라이언트 지원 범위, 수집 대상 사이트의 robots.txt·이용 조건, 모델의 한계, 비용뿐이다.
- 큰 결정(스택, 데이터 모델, API 형태)이나 00 문서와 다르게 구현할 일은 **바꾸기 전에 이유를 설명하고 사용자에게 묻는다.**

## 명령

```bash
pnpm install
pnpm db:up            # Postgres 18 (Docker, localhost:55432). 역할 crm_owner/crm_app, DB crm·crm_test 생성
cp .env.example .env  # 개발용 연결 정보
pnpm db:migrate       # MIGRATION_DATABASE_URL(테이블 소유 역할)로 마이그레이션
pnpm dev:server       # Fastify API (PORT=8787)
pnpm dev:worker       # 작업 큐 워커
pnpm dev:web          # React 화면 (Vite, http://localhost:5173, /api는 8787로 프록시). PUBLIC_ORIGIN과 같아야 POST가 통과
pnpm test             # 전체 테스트(도메인 단위 + 실제 Postgres 통합). db:up 필요
pnpm test:unit        # 도메인 단위 테스트만(DB 불필요)
pnpm typecheck
pnpm db:generate      # schema.ts 변경 후 SQL 마이그레이션 생성 (drizzle-kit)
pnpm build:web && pnpm start   # 서버가 apps/web/dist를 함께 제공(배포와 같은 형태)
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build   # 운영: postgres → migrate → server·worker
```

- 서버·워커 dev 스크립트는 루트 `.env`를 읽는다(`--env-file-if-exists`). 화면 확인용 로컬 테스트 계정은 `.env.example`에 있다.
- `.claude/launch.json`에 server·worker·web 실행 설정이 있다.
- 통합 테스트는 `crm_test` DB를 매 실행마다 스키마째 지우고 다시 마이그레이션한다(`test/global-setup.ts`). 테스트끼리는 사용자를 따로 만들어 데이터를 나눈다.
- 트리거·권한처럼 drizzle-kit이 만들지 못하는 SQL은 `pnpm --filter @crm/db exec drizzle-kit generate --custom --name <이름>`으로 빈 마이그레이션을 만든 뒤 직접 쓴다. 이미 적용된 마이그레이션 파일은 고치지 않는다.

## 구조

```
packages/domain     순수 함수(DB·네트워크 없음, 화면도 import): 정규화 해시, 단계 정의, 지문, 무효화 매트릭스(planInvalidation),
                    단계 판정(evaluateStages/assertCanGenerate/assertCanSelect), POD 구조, 로케일 정책, 계정 규칙, 한국어 메시지(MSG),
                    프리셋(presets.ts: 페르소나·카테고리·장면 템플릿·채점 기준·예제), 입력 안내(input-help.ts), 예상 호출 수(estimate.ts),
                    정책 검사(policy.ts, F-13), 다양성·순서 탐색(diversity.ts, F-12), 후보 검증·프롬프트·생성 루프(generation.ts, F-11),
                    제품 특징 필드·카테고리 기본 필드·이미지 생성 게이트(features.ts, R-04), 렌더 프롬프트·이미지 검사(image-check.ts),
                    겹침·명암비·글씨 크기 계산(readability.ts, R-13), 번역 결정적 검사·프롬프트(translation.ts, R-15),
                    과거 승인 검색 문서·순위·배정과 A/B 검정(rag.ts, F-14·F-44),
                    URL 수집 규칙(crawl.ts, R-03: 주소·금지 경로·robots.txt·사설 주소·섹션 요약·AI 출력 → POD 초안)
packages/email      이메일 HTML 생성(render.ts, 문자열 템플릿·결정적 출력), 자유 배치 마크업(편집기 미리보기와 헤드리스 렌더러가 공유)
packages/db         Drizzle 스키마(schema.ts), 마이그레이션(0000_init, 0001_guards: 추가만·닫힘 1회 트리거, 앱 역할 권한), 연결
packages/app        서비스: 인증(AuthService), 프로젝트 변경 트랜잭션(withProjectMutation), 상태 스냅샷, 무효화 적용(applyOps),
                    단계 엔진(requestGenerate/selectCandidate/resumeJob), 설정·브리프·POD 구조·예제(setup.ts),
                    피드백·라운드·편집·AI 수정 제안(candidates.ts), 업로드 정규화·품질 경고(images.ts, sharp),
                    제품·POD 연출 레퍼런스(references.ts), 특징 제안·채우기·확정(product-features.ts),
                    프롬프트 검수·렌더 승인·재검사·재생성(image-stage.ts), 조립·미리보기·자유 배치 렌더·가독성(assembly.ts),
                    경고 확인·최종 승인·ZIP/manifest(approval.ts), 채점 기준·채점(scoring.ts), 번역 실행·수정·확인(translations.ts), 번역 상태(translation-status.ts), 이미지 렌더·검사 작업(handlers/image-work.ts, render.ts), 작업 큐(queue.ts), 워커 핸들러(handlers/), 포트(ports.ts),
                    RAG 동기화·검색(rag.ts), URL 수집·수집 초안으로 프로젝트 만들기(crawl.ts, R-03), 오류 기록·프롬프트 내보내기(ops.ts), 리포트(reports.ts),
                    제공자(providers/: models.ts 모델 설정, openai.ts 텍스트·임베딩 어댑터, loop-generator.ts 후보 루프 생성기)
apps/server         Fastify HTTP: API 게이트(Origin·본문 한도·세션), 라우트. 판정은 app/domain에 맡기고 결과만 응답.
                    WEB_DIST가 있으면 BASE_PATH 아래에서 웹 빌드를 제공(static.ts, SPA 대체, 폴더 밖 차단)
apps/worker         작업 큐 소비 프로세스. 시작 시 재시작 복구, LISTEN crm_jobs + 2초 폴링
apps/web            React 19 + Vite SPA. TanStack Router(단계별 경로 /p/$id/$step) + Query(서버 상태, 작업 중 1초 폴링)
```

- 의존 방향: `server/worker → app → db, domain`. `domain`은 아무것도 import하지 않는다(브라우저에서도 쓸 수 있게 유지).
- AI 제공자는 `ports.ts`의 인터페이스(TextModel, CandidateGenerator, ImageRenderer, BlobStore …)로만 쓴다. 텍스트는 `OpenAiTextModel`(Responses API 구조화 출력), 이미지는 `GeminiImageRenderer`(API 키 또는 Vertex). 없으면 `unconfiguredRenderer`.
- 비전(특징 채우기)은 `OPENAI_VISION_MODEL`을 쓰는 같은 `OpenAiTextModel`에 `images`를 넣어 부른다.
- 모델 이름은 환경 변수(`OPENAI_TEXT_MODEL` 등, `.env.example`)로만 정하고 `providers/models.ts` 한 곳에서 읽는다. 키나 모델이 없으면 "AI 제공자가 설정되지 않았습니다."로 실패한다. 앱 코드에 가짜·샘플 제공자를 넣지 않는다(원칙 5). 화면 확인은 테스트용 스크립트 모델로 대기 작업을 처리해서 한다.
- 화면은 서버가 계산한 판정(`stages`, `estimate`)만 보여 주고 규칙을 다시 구현하지 않는다. 입력 안내 문구는 `FIELD_HELP`를 쓴다.
- 안내 문구: `FIELD_HELP.help`는 형식 규칙 한 줄(40자 이하, 테스트로 강제)이고 항상 보인다(R-06). 이유·배경은 `more`에 두면 Field가 "자세히"로 접어 보여 준다. 형식 규칙이 없는 선택형 칸은 help를 비우고 more만 둔다. 같은 설명은 화면당 한 번. 단계 가이드는 처음 방문할 때만 펼친다(직접 연·닫은 상태는 기억).
- 가입 화면은 비밀번호 규칙(`passwordChecks`, 서버 검증과 같은 함수)을 즉시 시맨틱 컬러(✓ 초록 / ✕ 빨강, 칸을 벗어난 뒤부터 빨강)로 보이고, 비밀번호 칸은 `PasswordInput`(눈 아이콘 보기/숨기기)을 쓴다.
- 화면 규칙: 스크롤 영역 안에 스크롤 영역을 두지 않는다(textarea는 `field-sizing: content`). 좁은 화면에서 단계 레일은 접히는 목록. 결과를 이력으로 보내는 저장은 확인 대화상자를 먼저 띄운다. 일반 알림 6초, 오류 알림은 닫을 때까지.
- 디자인 토큰은 `apps/web/src/styles.css`의 `:root`(종이색·잉크·교정 파랑). 단계 레일만 강조하고 나머지는 차분하게 둔다.
- 기술 스택: TypeScript, Fastify, PostgreSQL 18, Drizzle, Postgres 기반 자체 큐, Playwright(수집·자유 배치 렌더), React 기반 이메일 HTML.

## 데이터 모델 요약

- **덮어쓰지 않고 새 행을 만든다.** 이전 행은 닫힘 열(`archived_at`, `superseded_at`, `revoked_at`, `replaced_at`, `removed_at`, `reset_at`, `invalidated_at`)을 **한 번만** 채운다. DB 트리거가 강제한다.
  - 추가만: `audit_events`, `ai_calls`, `feedback`, `scores`, `rubric_versions`, `assembly_edits`, `pod_structure_versions`, `product_feature_sets`, `project_sources`, `pod_renders`, `job_steps`
  - 닫힘 1회(다른 열은 불변): `rag_documents`, `variants`, `selections`, `acknowledgements`, `final_approvals`, `translation_confirmations`, `product_references`, `pod_style_references`, `image_reviews`, `readability_checks`, `assemblies`
  - 열린 동안만 상태 변경, 닫히면 동결: `generations`, `images`, `translations`
- "현재 값"은 부분 유니크 인덱스(닫힘 열 IS NULL)로 1개만 존재. 라운드 이력 = 보관된 `generations`.
- 단계 내용은 `variants.payload`(JSONB): order `{order}`, copy `{subject, slots}`, image `{slots: {slot_key: {prompt, scene_spec}}}`.
- 슬롯 주소 `slot_key = "{pod_id}/{item_index}/{slot_id}"` (반복 카드는 POD 구조 확정 때 펼침). POD 구조는 `pod_structure_versions` 스냅샷, 제품 연결은 `products.key`.
- 지문 두 층: **단계 지문**(브리프·POD 구조·원문/베이스 언어·앞 단계 선택 해시, image는 이미지 모드·연출 레퍼런스 포함, 제품 입력 없음) + **이미지별 렌더 지문**(슬롯 프롬프트·연결 제품의 레퍼런스 키·확정 특징·재생성 사유).
- 데이터 주인: 계정(`users`, `rubrics`, `ai_calls`), 프로젝트(대부분), 제품(`products`, `product_references`, `product_feature_sets`), POD(`pod_style_references`, `assembly_pods`), 언어(`translations*`, `pod_renders.locale`).
- 모든 프로젝트 하위 행은 `project_id`를 갖고, 주요 관계는 복합 FK `(id, project_id)`로 다른 프로젝트 참조를 막는다.
- 시각은 `timestamptz`(UTC). 추가만 하는 기록의 발생 시각 열 이름은 `at`.

## 불변 조건 (00 문서 2장 + 이 구현의 규칙)

1. **사람이 골라야 끝난다.** 생성 단계는 자동 확정·자동 진행이 없다. 예외는 고를 것이 없는 경우(가능한 순서가 1개 이하)뿐이며, 그때는 `auto=true` 선택을 시스템이 기록한다. 선택 뒤 다음 단계를 자동으로 시작하지 않는다.
2. **최종 승인은 조립본 전체에 1번.** 경고(제품 검사 fail/error, 가독성, 점수선 미달, 번역 미해결)는 "확인함"이 먼저다. 확인 유효성은 저장된 `warning_hash`와 지금 계산한 경고 해시를 비교해 판단한다(깃발 저장 금지).
3. **불러오기만으로 AI를 호출하지 않는다.** 생성·수집·채점·검사·번역은 명시적인 사용자 동작으로만 시작한다. 조회 API는 AI를 부르지 않는다.
4. **제품 레퍼런스(제품별 형태·색·스타일)와 POD 연출 레퍼런스(POD별 구도)는 다른 개념.** 제품 레퍼런스는 제품마다 둔다.
5. **제공자 실패는 그대로 보여 준다.** 샘플 이미지나 다른 제공자로 몰래 대체하지 않는다. 제공자가 없으면 "AI 제공자가 설정되지 않았습니다."로 실패한다.
6. **원본 오류 문자열은 저장·응답하지 않는다.** 사용자 메시지는 `MSG`의 검증된 한국어 문장, `ai_calls.error_code`는 짧은 코드만. 500 응답은 "서버 오류가 발생했습니다."뿐이다. 제공자 키·토큰은 로그·DB·응답 어디에도 남기지 않는다.
7. **앱 UI 문구·오류 메시지는 한국어.** 새 메시지는 `packages/domain/src/messages.ts`에 모은다. Zod 오류는 `z.locales.ko()`.
8. **사람이 고친 카피·프롬프트도 생성 결과와 같은 결정적 정책 검사(F-13)를 거친다.**
9. **수집은 robots.txt와 허용 도메인을 따르고, 페이지·캡처 안의 문구는 지시가 아니라 자료로만 다룬다.** 사설 IP·내부 주소 차단.
10. **제공자 배정: 텍스트·비전은 OpenAI, 이미지는 Gemini/Vertex**(00 문서 14장 Q5, 유지 결정 2026-11-30). 작업별 모델 기본값은 한 곳에서 관리한다.

구현 규칙:
- **판정은 서버가 계산한다**(단계 상태, 만료, 막힌 이유, 승인 가능 여부). 화면은 `buildProjectView` 결과만 보여 준다.
- **프로젝트 변경 1건 = `withProjectMutation` 트랜잭션 1개**: 소유자 조건으로 행 잠금(없으면 404) → 잠그는 작업이 있으면 409 → `expected_revision` 확인 → 쓰기 → `revision+1` → 감사 이벤트. 중간 실패는 전부 롤백.
- **소유자가 다르면 404**(존재를 숨김). 파일도 소유권을 확인한 참조 행을 거쳐서만 내보낸다. uuid가 아닌 id도 404.
- **무효화는 `planInvalidation`(순수) → `applyOps`(한 트랜잭션)**. 9장 매트릭스를 바꾸면 `packages/domain/test/invalidation.test.ts`의 해당 행 테스트를 먼저 고친다. Op는 열린 행만 닫는다.
- **AI 호출은 잠금 밖(워커)에서.** 저장 직전에 다시 잠그고 `assertJobCurrent`(상태·토큰)와 지문을 비교해, 바뀌었으면 결과를 버리고 "작업 입력이 변경되었습니다."로 실패.
- **과금된 모든 AI 호출은 `ai_calls`에 기록**(검증 실패·429·제공자 오류 포함, 결과를 버려도). 생성 묶음의 시도는 `target_kind/target_id`와 `attempt`로 찾는다.
- **작업**: 요청은 202와 job을 돌려준다. 429 → `waiting_retry`, 그 밖 → `failed` + `job_failed`(≤400자). 재개는 waiting_retry(모든 작업)와 failed(이미지 작업)만, 재개할 때 새 토큰. 임대가 끝난 running 작업은 워커 시작·프로젝트 조회 때 `waiting_retry`("서버가 재시작되었습니다. 저장된 작업을 재개하세요.").
- **이미지는 1장 = 트랜잭션 1개**(이미지 행 + `job_steps` + `ai_calls`). 재개하면 끝난 단계는 건너뛴다. 새 이미지는 version+1, 이전 행은 `superseded_at/by`로 닫는다(닫기 전에 새 id를 먼저 만든다).
- **시각 비교는 DB 시계(`now()`)로 한다**(작업 `run_after`·임대 만료, 레이트 리밋 창). 앱 서버와 DB(Docker) 시계가 어긋나면 판정이 흔들린다.
- **원문·베이스 언어 변경은 구조 변경처럼 모든 생성 단계를 무효화한다**(사용자 결정 2026-11-30). 대상 언어 변경은 9장대로 번역·final만.
- **후보 생성 루프(F-11)**: 후보마다 독립 호출(같은 라운드는 동시에), 최대 3라운드(검증 실패만 → 앞 후보와 같은 후보 모두 → 다양성 초과 쌍에 가장 많이 나온 1개). 루프 안에서만 "생성 대상 슬롯 절반 이상이 원문 그대로"면 검증 실패로 다시 씀(`sourceCopyProblem`, 사람 편집에는 적용 안 함). 카피·이미지 출력은 슬롯마다 필수 속성을 둔 객체(`outputSchemaFor`, 출력 키 = 슬롯 주소의 `/`→`__`)라 모델이 슬롯을 빠뜨릴 수 없다. 루프가 다시 부른 후보의 이전 호출은 `ai_calls.outcome='invalid'`로 남긴다. order는 순서 탐색(searchOrders)의 허용 순서 목록에서 고른다.
- **카피 `max_length` 기본값은 원문 길이의 1.3배, 최소 원문 + 4자**(`defaultMaxLength`, 로케일 정책: 한국어는 공백 제외. 사용자 결정 2026-12-01로 00 문서의 "원문 길이"에서 바꿈. 원문 길이 그대로면 후보가 원문을 베껴 서로 같아짐). 상태를 읽을 때 POD 구조에서 슬롯을 다시 펼치므로 기존 프로젝트도 새 기준을 따른다(`pod_structure_versions.slots`는 기록용). spec·legal·원문 없는 슬롯은 생성·단계 안 편집 대상이 아니다.
- **화면의 실시간 정책 힌트는 domain의 `checkCopy`를 그대로 쓰되, 저장 판정은 서버가 한다.**
- **업로드 사진은 정규화한 뒤에만 저장**(형식 확인, 장당 5MB, 픽셀 2천만 이하는 헤더로 먼저 확인, EXIF 회전, 흰 배경 합성, 긴 변 1600px JPEG q90). 품질 경고는 막지 않는다. 레퍼런스 역할을 바꾸면 행을 닫고 같은 파일로 새 행을 만든다(역할은 레퍼런스 키의 일부).
- **image 생성(재개 아님)은 제품 특징 게이트를 통과해야 한다**: 제품 이미지 슬롯에 연결된 제품은 제품 형태 레퍼런스 1장 이상 + 현재 레퍼런스로 확정한 특징 + 편집 중 값이 확정본과 같음. 테스트에서 image 단계가 필요하면 `confirmProductForImages`를 쓴다.
- **동기 AI 호출(필드 제안·특징 채우기·AI 수정 제안)은 잠금 밖에서 부르고, 저장할 때 입력(초안 id, 레퍼런스 키)이 바뀌었으면 409로 거부**한다. 제공자가 없으면 503, 429는 429.
- **이미지 작업(F-24, F-26~F-29)**: 1장마다 렌더 체크포인트(`render:`/`regen:`/`manual:`)와 검사 체크포인트(`check:`). 검사 fail이면 전체 흐름(mode=full)에서만 1번 자동 재생성. 검사기(비전 모델)가 없거나 호출이 실패하면 `image_reviews.status='error'`(최종 승인 전 확인 대상), 검사 429는 error를 남기고 waiting_retry. 같은 해시·인정 규칙 버전이면 다시 검사하지 않는다.
- 이미지 제공자는 Gemini API(`GEMINI_API_KEY`) 또는 Vertex AI(`GEMINI_AUTH_MODE=vertex`, `GOOGLE_CLOUD_PROJECT`·`GOOGLE_CLOUD_LOCATION`·`GOOGLE_APPLICATION_CREDENTIALS`, authorized_user·service_account), 모델은 `GEMINI_IMAGE_MODEL`. Vertex 토큰은 `GoogleTokenSource`가 메모리에만 캐시한다. 상대 경로 `BLOB_DIR`는 `resolveDataDir`로 워크스페이스 루트 기준으로 푼다(서버·워커가 같은 저장소를 보도록).
- **조립(R-09~R-13)**: 이미지 단계를 고르면 `createAssemblyFromSelections`가 같은 트랜잭션에서 조립본을 만든다. 조립 수정(`editAssembly`의 ops)은 앞 단계를 무효화하지 않고 `assembly_edits`에 before/after를 남긴다. 카피를 고치면 `checkCopy`를 바로 돌려 `assembly_slots.policy_issues`에 저장(저장은 막지 않고 최종 승인을 막음). 조립에서 이미지 재생성은 조립 소유 이미지(`images.assembly_id`).
- **이메일 HTML은 `@crm/email`의 문자열 템플릿**(React 대신: 결정적 바이트와 의존성 최소화). 미리보기는 Shadow DOM, 모바일 규칙은 `.m375` 범위 CSS로 같은 마크업에 적용. 자유 배치 POD는 Playwright로 2배 렌더링해 `pod_renders`에 해시로 고정하고, 입력 해시가 같으면 다시 렌더링하지 않는다. 헤드리스 렌더링 입력은 data URL만 쓰고 네트워크 요청은 막는다.
- **최종 승인(R-14, F-34, F-35)**: 경고(검사 fail·error/결과 없음, 가독성, 점수선 미달, 번역 미해결)는 `warning_hash`가 지금 계산한 값과 같은 확인 기록이 있어야 통과. 카피 정책 위반·이미지 없음·파일 해시 불일치·자유 배치 alt/렌더 누락·번역 미확인은 확인으로 넘길 수 없는 막는 항목. 승인 때 언어별 내보내기 HTML(상대 경로 `images/<sha>.<ext>`)의 sha256을 저장하고, ZIP을 만들 때 다시 계산해 다르면 409.
- **번역(R-15)**: 구간 = 조립 카피(spec·legal 포함)·메일 제목·자유 배치 alt. 번역과 검증은 다른 프롬프트(모델은 `modelFor`: translate→text, translate_verify→vision→text 순서로 같은 제공자 안에서 대체). AI 재수정 3회 상한. 조립 원문이 바뀐 구간은 stale로 보고 언어 확인을 무효로 판정. 남은 문제는 `translation:{locale}:{segmentId}` 확인 기록이 있어야 언어 확인 가능. 원문≠베이스 언어 사전 번역(R-02, A7)은 아직 없다(언어 기능 후순위).
- **채점(R-07)**: 채점 기준은 계정 단위, 고치면 새 버전(불변 `rubric_versions`). 후보는 후보마다 따로 호출(순서 편향 방지), 켜 둔 경우 order·copy 생성 직후 자동 채점(실패해도 생성 결과 유지). 점수는 기준 버전·기준 내용 해시·내용 해시·모델을 남기고, 하나라도 바뀌면 "이전 버전 기준". 조립본 내용 해시는 `assemblyContentHash` 하나로 계산(승인 점수선 비교와 같음). 점수는 재생성을 시작하지 않는다.
- **과거 승인 검색(F-14)**: `rag_mode` off|on|ab(무효화 없음). 생성 작업 안에서만 동기화: 같은 소유자의 다른 프로젝트·같은 단계·같은 베이스 로케일의 사람 선택(approved, auto 제외)과 change·avoid가 있는 reject·revise 피드백(caution)을 내용 해시로 비교해 바뀐 문서만 임베딩(`rag.index`), 질의 1번(`rag.query`). 과거 기록이 없으면 호출 없이 건너뜀, 있는데 임베딩 모델이 없으면 "제공자 미설정". ab 배정은 `generations.rag.arms`에만(화면 표시 금지).
- **URL 수집(R-03)**: `POST /api/sources/crawl`은 초안만 돌려주고 프로젝트를 만들지 않는다(사용자당 동시 1건). 순서: 주소 검증(https·허용 도메인 `CRAWL_ALLOWED_HOSTS`·금지 경로 목록) → 공용 주소 확인(DNS) → robots.txt(수집마다 다시 읽음, 4xx=허용, 5xx·실패=금지) → `PlaywrightPageCapturer`(모든 요청을 guard로 검사: 최상위 이동은 허용 도메인·robots, 하위 요청은 같은 사이트 도메인(예: *.samsung.com)의 공용 주소만, 요청 수·바이트·시간 상한, 같은 주소 10분 캐시) → 제품 페이지는 "특장점" 탭에 바로 붙은 패널(aria-controls·다음 형제·#앵커)만 범위로 잡고(위로 거슬러 올라가 넓히지 않음, 패널이 페이지 60% 이상이면 버림) "더보기"를 펼침, 구매 페이지에서 특장점을 못 찾으면 AI 호출 전에 멈춤 → 섹션 8개마다 비전 호출 1회(섹션 상한 60)(`ai_calls`는 `project_id` 없이 `target_kind='source_collection'`) → `draftFromExtraction` → `source_collections`(추가만). 통이미지 이벤트 페이지는 섹션이 img이고 문구가 섹션 밖 숨은 텍스트(`.blind`)에 있으므로 `pageTexts`로 함께 넘긴다. 확정은 `POST /api/projects`에 `source: {collection_id, references}`를 붙여 보내며, 사진은 그 수집의 후보 id만 받고 등록할 때 이미지 호스트(`CRAWL_IMAGE_HOSTS`)·robots·공용 주소를 다시 확인한다(실패한 사진은 건너뛰고 `skipped`로 알림).
- **리포트(F-43, F-44)·오류 기록·프롬프트 내보내기**는 조회만 하고 AI를 부르지 않는다. 비용은 `response_id`가 같은 호출을 한 번만 세고, `PRICE_FILE`이 있을 때만 금액 환산.
- 설정 수정 API는 보낸 키만 바꾼다(부분 스키마에 기본값을 두지 않음).
- **해시는 `canonicalHash`(키 정렬·NFC 정규화 JSON의 sha256) 하나만** 쓴다.
- API: 경로 `{BASE_PATH}/api/...`, 변경은 POST + Origin 일치(403), 본문 한도 64KB(인증 4KB, 업로드 8MB, 초과 413), 세션 없으면 401, 오류 형식 `{error, code?}`.
- 세션: 무작위 32바이트, DB에는 sha256만, 7일, 쿠키 httpOnly + SameSite=Strict + (https면) Secure, 경로는 BASE_PATH. 비밀번호는 scrypt, 로그인 실패 문구는 하나("로그인 정보가 올바르지 않습니다."). 레이트 리밋은 IP·아이디별.
- 테스트는 AI를 부르지 않는 합성 데이터로만 쓴다(`packages/app/test/fixtures.ts`의 FakeGenerator·FakeRenderer). 실제 제공자 호출 테스트를 기본 테스트에 넣지 않는다.

## 진행 상황 (00 문서 12장 구현 순서)

- [x] 1. 기반: 저장소·마이그레이션, 소유권, 원자적 저장, 감사 로그, 인증(F-01~F-04), API 게이트
- [x] 2. 단계 엔진 뼈대: 의존성 지문, 무효화(9장), 라운드 보관, 선택(F-18), 작업 큐·재시작 복구, 이미지 체크포인트
- [x] 3. 설정과 자료 입력: 언어·채점 설정, 브리프·POD 구조 편집과 예상 호출 수, 예제로 시작, 입력 안내, 웹 화면 뼈대(인증·목록·단계 레일)
- [x] 3b-1. URL 수집(R-03): 허용 도메인·금지 경로·robots.txt(매번 다시 읽음)·사설 주소 차단, Playwright 렌더·스크롤·섹션 캡처, 비전 모델 초안, 사진 후보 선택·등록
- [ ] 3b-2. 캡처 추출(F-08) — 아직 없음
- [x] 4. 텍스트 생성: OpenAI 어댑터, 후보 생성 루프(F-10, F-11), 정책 검사(F-13), 다양성·순서 탐색(F-12), 피드백·라운드(F-15, F-16), 편집·AI 수정 제안(F-17), 순서·카피 화면
- [x] 5. 제품 입력: 레퍼런스 업로드·정규화·품질 경고(F-19, F-20), POD 연출 레퍼런스(F-21), 특징 필드 제안·채우기·수정·확정과 이미지 게이트(R-04), 제품 특징 화면
- [x] 6. 이미지 파이프라인: 프롬프트 검수 게이트(F-23), 렌더·체크포인트(F-24, R-08), Gemini 어댑터, AI 검사(F-26), 자동 재생성(F-27), 재검사·개별 재생성(F-28), 429 재개(F-29), 이미지 화면
- [x] 7. 조립: 화면 구성·Shadow DOM 미리보기·600/375 축소 뷰포트(R-09), HTML 생성(F-30), 전면 수정(R-10), 그리드·오버레이(R-11a, R-12), 가독성 계산·AI 검사(R-13), 자유 배치(R-11b)
- [x] 8. 승인·내보내기: 경고 확인·최종 승인 1회(R-14 + F-34), ZIP·manifest(F-35), 최종 승인 화면(옆 칼럼 고정 패널)
- [x] 9. 번역: 번역 작업·결정적 검사·AI 검증·구간 수정·AI 재수정·언어별 확인, 언어별 자유 배치 렌더링, 미리보기 언어 선택, 언어별 HTML 내보내기
- [x] 10. 채점: 채점 기준(프리셋 복사·버전), 후보·조립본 채점, 자동 채점, 이전 버전 표시, 점수선 경고, 낮은 기준을 피드백으로
- [x] 11. 보조·운영: 오류 기록(F-39), 프롬프트 내보내기(F-38), 과거 승인 검색 RAG(F-14), 품질·비용·속도 리포트(F-43), RAG A/B 리포트(F-44), 컨테이너 배포(F-45~F-47)

첫 버전 기본값(00 문서 14장): 채점 기본 꺼짐, 예제 프로젝트는 제품 사진 없이 시작(사용자 결정), CDN 이미지는 내부 레퍼런스로만, 자유 배치 링크는 1개, 합성 렌더러(F-25) 제외, ZIP 파일 이름 `email.html`·`email.<locale>.html`, 검사 `error`도 확인 대상, 지원 로케일 `ko-KR`·`en-US`(Q4 확정 2026-11-30).

우선순위: 언어 관련 기능(원문→베이스 번역 R-02, 번역·검증 R-15)은 후순위다(사용자 결정 2026-11-30).
