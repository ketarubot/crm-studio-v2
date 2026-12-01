# 01. 데이터 모델 설계안 (검토용)

> 기준: `crm-studio/docs/00-rebuild-requirements.md` (이하 "00 문서").
> DB: PostgreSQL 18. 스키마는 Drizzle(TypeScript)로 쓰고, 트리거·권한은 SQL 마이그레이션으로 둡니다.
> 상태: **승인됨(2026-11-30)**. 1·2단계 구현 기준. 구현하면서 더한 것은 §9에 적었습니다.

---

## 0. 설계 원칙

1. **바뀌는 것은 "현재 포인터", 남는 것은 "행".** 생성 결과, 선택, 특징, 이미지, 확인 기록은 덮어쓰지 않고 새 행을 만듭니다. 이전 행은 `archived_at` / `superseded_at` / `revoked_at` 같은 "닫힘" 시각을 한 번만 채웁니다. 라운드 보관(4.3)이 별도 복사 작업 없이 됩니다.
2. **단계가 늘어나도 테이블은 늘지 않습니다.** 생성 단계는 `stage` 열 값일 뿐이고, 단계별 내용은 `variants.payload`(JSONB, Zod 스키마로 검증)에 둡니다. 단계 순서와 의존 관계는 코드의 단계 정의 표 한 곳에서 관리합니다.
3. **판정은 저장하지 않고 계산합니다.** "선택이 만료됐는가", "경고 확인이 유효한가", "점수가 이전 버전인가"는 저장된 해시와 현재 해시를 비교해 서버가 계산합니다. 깃발(flag)을 따로 두지 않으니 갱신을 빠뜨려 상태가 어긋날 일이 없습니다.
4. **모든 프로젝트 하위 행은 `project_id`를 직접 가집니다.** 소유권 검사가 한 번의 조인으로 끝나고, 복합 외래 키 `(project_id, id)`로 다른 프로젝트의 행을 참조하는 실수를 DB가 막습니다.
5. **파일은 해시 주소로 저장합니다**(`blobs.sha256`). 파일에 직접 접근하는 경로는 없고, 항상 소유권을 확인한 참조 행(`images`, `product_references` 등)을 거칩니다.

### 공통 규칙
- 기본 키: `uuid` (PostgreSQL 18 내장 `uuidv7()`, 시간순 정렬). 감사 로그만 `bigint identity`(삽입 순서 보장).
- 시각: 모두 `timestamptz`(UTC로 저장·응답). **추가만 하는 기록 테이블의 발생 시각은 `at`**, 상태가 바뀌는 엔티티는 `created_at`/`updated_at`.
- 사람 기록: 로그인 계정 `actor_user_id`와 화면에서 입력한 검수자 이름 `reviewer_name`(≤80자)을 함께 남깁니다.
- 해시: 정규화 JSON(키 정렬, NFC) → sha256 hex. 함수 하나(`canonicalHash`)만 씁니다.
- 슬롯 주소 `slot_key`: `"{pod_id}/{item_index}/{slot_id}"`. 반복 카드(`repeat`)는 POD 구조 확정 때 펼쳐서 `item_index`를 붙이고, 반복이 없으면 `0`입니다. 메일 제목은 `"$subject"`, 자유 배치 alt는 `"{pod_id}/$alt"`.

---

## 1. 엔티티와 데이터 주인

```
계정 ─┬─ sessions, rate_limit_hits
      ├─ rubrics ─ rubric_versions                  (계정 단위 채점 기준)
      ├─ ai_calls                                   (계정 단위, project_id 선택)
      ├─ source_collections                         (URL 수집 결과, 계정 단위)
      └─ projects ─┬─ project_sources
                   ├─ pod_structure_versions        (POD 구조 스냅샷)
                   ├─ pod_style_references          (POD 단위)
                   ├─ products ─┬─ product_references        (제품 단위)
                   │            └─ product_feature_sets      (제품 단위)
                   ├─ generations ─ variants ─ images ─ image_reviews
                   ├─ selections, feedback
                   ├─ assemblies ─┬─ assembly_pods            (POD 단위)
                   │              ├─ assembly_slots
                   │              ├─ assembly_edits
                   │              ├─ readability_checks      (POD × 언어)
                   │              └─ pod_renders             (POD × 언어)
                   ├─ translations ─┬─ translation_segments  (언어 단위)
                   │                └─ translation_confirmations
                   ├─ scores, acknowledgements, final_approvals
                   ├─ jobs ─ job_steps
                   └─ audit_events
blobs (해시 주소 파일, 주인 없음 — 참조 행으로만 접근)
```

| 주인 | 테이블 |
|---|---|
| **계정** | `users`, `sessions`, `rate_limit_hits`, `rubrics`, `rubric_versions`, `ai_calls` |
| **프로젝트** | `projects`, `project_sources`, `pod_structure_versions`, `generations`, `variants`, `selections`, `feedback`, `assemblies`, `assembly_edits`, `scores`, `acknowledgements`, `final_approvals`, `jobs`, `job_steps`, `audit_events` |
| **제품** | `products`, `product_references`, `product_feature_sets` |
| **POD** | `pod_style_references`, `assembly_pods`, `assembly_slots`(slot_key의 pod_id) |
| **언어** | `translations`, `translation_segments`, `translation_confirmations`, `pod_renders.locale`, `readability_checks.locale`, `final_approvals.content_hashes` |
| (공유) | `blobs` |

---

## 2. 테이블 정의

표기: `PK` 기본 키, `FK` 외래 키, `UQ` 유니크, `IX` 인덱스, `*` NOT NULL. "닫힘 1회" = NULL → 값으로 한 번만 바꿀 수 있고(트리거로 강제) 다른 열은 바꿀 수 없음.

### 2.1 계정

**users**
| 열 | 타입 | 설명 |
|---|---|---|
| id* | uuid PK | |
| nickname* | text | 표시용 원문 (NFKC 후 2~20자) |
| nickname_key* | text UQ | NFKC + 소문자. 대소문자 무시 중복 검사 |
| legacy_email | text UQ NULL | 기존 이메일 형식 아이디(F-02) |
| password_hash* | text | `scrypt$N$r$p$salt$hash` |
| created_at* | timestamptz | |

**sessions** — `id PK, user_id* FK→users ON DELETE CASCADE, token_hash* bytea UQ, expires_at*, created_at*`. IX `(user_id)`, IX `(expires_at)`.
토큰 원문(32바이트)은 쿠키에만 있고 DB에는 sha256만 둡니다.

**rate_limit_hits** — `bucket* text, at* timestamptz`. IX `(bucket, at)`. 버킷 예: `signup:ip:1.2.3.4`, `login:user:nick`. 창(window) 안의 개수를 세고, 오래된 행은 로그인·가입 때 정리합니다(다중 서버에서도 동작).

**rubrics** — `id PK, owner_id* FK→users, name*, preset_key NULL, current_version* int, created_at*, archived_at NULL`. IX `(owner_id)`.
**rubric_versions** (추가만) — `PK(rubric_id, version), scope* text[], criteria* jsonb, threshold NULL, content_hash*, at*`. 기준을 고치면 새 버전 행을 넣고 `rubrics.current_version`을 올립니다.

**ai_calls** (추가만) — 과금된 **모든** AI 호출. 검증 실패·제공자 오류 포함.
| 열 | 타입 | 설명 |
|---|---|---|
| id* | uuid PK | |
| owner_id* | uuid FK→users | 프로젝트가 생기기 전 호출(F-07, F-08, R-03)도 기록 |
| project_id | uuid FK NULL | |
| job_id | uuid FK NULL | |
| purpose* | text | `generate.order`, `generate.copy`, `image.render`, `image.check`, `crawl.structure`, `features.fields`, `translate`, `translate.verify`, `score`, `readability`, `suggest.*`, `embed` … |
| target_kind / target_id | text / uuid NULL | 예: `generation`, `variant`, `image`, `feature_set`, `translation` |
| attempt | jsonb NULL | `{variant_index, round, reason}` — 생성 루프의 몇 번째 시도인지 |
| provider*, model* | text | |
| prompt_sha256* | text | |
| response_id | text NULL | 중복 집계 제거용(F-43) |
| usage | jsonb NULL | 토큰·이미지 수 |
| outcome* | text | `ok` · `invalid`(검증 실패) · `rate_limited` · `provider_error` · `timeout` |
| error_code | text NULL | 검증된 짧은 코드만. **원본 오류 문자열은 저장하지 않음**(원칙 6) |
| duration_ms | int NULL | |
| at* | timestamptz | |

IX `(project_id, at)`, IX `(target_kind, target_id)`, IX `(owner_id, at)`, IX `(response_id)`.

**blobs** — `sha256* text PK, size* int, mime* text, width int, height int, storage_key* text, created_at*`. 같은 파일은 한 번만 저장.

### 2.2 프로젝트

**projects**
| 열 | 타입 | 설명 |
|---|---|---|
| id* | uuid PK | |
| owner_id* | uuid FK→users | IX `(owner_id, updated_at DESC)` — 목록(F-04) |
| schema_version* | int | |
| revision* | bigint | 모든 변경마다 +1. 요청의 `expected_revision`과 다르면 409 |
| source_locale*, base_locale* | text | 정책 파일이 있는 로케일만(저장 시 검증) |
| target_locales* | text[] | |
| scoring* | jsonb | `{enabled, scope[], rubric_id, threshold}` |
| image_mode* | text | `generative` (합성 `composite`는 보류) |
| rag_mode* | text | `off｜on｜ab` |
| brief* | jsonb | `{persona, persona_description, intensity, goal}` |
| brief_hash* | text | |
| current_pod_version | int NULL | → `pod_structure_versions` |
| generation_feedback | text NULL | ≤2000자 |
| list_stage, list_status | text | 목록 표시용(같은 트랜잭션에서 갱신) |
| created_at*, updated_at* | timestamptz | |

**project_sources** (추가만) — `id, project_id*, kind* url|capture|manual|preset, url, fetched_at, robots_checked_at, content_hash, ai_call_ids uuid[], collection_id→source_collections, at*`. 캡처 파일 자체는 저장하지 않음(F-08).

**source_collections** (추가만, 계정 단위) — URL 수집(R-03) 결과. `id, owner_id*, url*, final_url*, title*, fetched_at*, robots_checked_at*, content_hash*(페이지 캡처 요약의 해시), draft* jsonb {pods, products, notes}, image_candidates* jsonb [{id, url, alt, width, height, product_key}], ai_call_ids* uuid[], at*`. 프로젝트를 만들기 전이라 계정에 둡니다. 초안은 편집 화면을 채우는 데만 쓰고, 사람이 확정하면 `project_sources.collection_id`가 가리킵니다. 사진은 이 후보 목록에 있는 것만 레퍼런스로 등록할 수 있습니다.

**pod_structure_versions** (추가만) — POD 구조 스냅샷. 고칠 때마다 새 버전.
| 열 | 설명 |
|---|---|
| PK(project_id, version) | |
| pods* jsonb | PodTemplate 배열. `pod_id`는 버전이 바뀌어도 유지되는 안정 ID |
| slots* jsonb | 펼친 슬롯 목록 `[{slot_key, pod_id, item_index, slot_id, kind: image｜copy, role/purpose, aspect_ratio, max_length, source_text: {<locale>: text}, product_ids[]}]`. 저장 당시 기록용이며, 상태를 읽을 때는 `pods`에서 다시 펼침(기본 `max_length` 규칙이 바뀌어도 따라감) |
| content_hash* | 의존성 지문 입력 |
| base_translation | jsonb NULL — 원문≠베이스 언어일 때 번역·검증 결과와 사람 확인(A7) |
| at* | |

**pod_style_references** — `id, project_id*, pod_id* text, blob_sha256* FK, name, quality_warnings jsonb, ordinal, added_at*, removed_at NULL(닫힘 1회)`. UQ `(project_id, pod_id, blob_sha256) WHERE removed_at IS NULL`. 활성 3장 상한은 쓰기 트랜잭션에서 검사.

### 2.3 제품

**products** — `id, project_id*, key*(프로젝트 안 고유, POD 구조가 이 키로 제품을 연결), ordinal*, name*, category*, draft_feature_set_id NULL, confirmed_feature_set_id NULL, created_at*`. UQ `(project_id, ordinal)`. 제품 추가·삭제는 프로젝트 생성 때만(F-09).

**product_references** — `id, project_id*, product_id* FK, blob_sha256* FK, name, role* product|color|style, quality_warnings jsonb, ordinal, added_at*, removed_at NULL(닫힘 1회)`.
UQ `(product_id, blob_sha256) WHERE removed_at IS NULL` → "이미 등록된 레퍼런스". 삭제해도 행과 파일은 남아 보관된 라운드가 참조할 수 있음(F-19).

**product_feature_sets** (추가만, 수정할 때마다 새 행)
| 열 | 설명 |
|---|---|
| id, project_id*, product_id* | |
| phase* | `fields`(필드 목록만) → `filled`(AI 채움/수정) → `confirmed` |
| fields* jsonb | `[{id, label, value, status: filled｜not_visible｜uncertain, source: image｜page_text｜human｜category_default, source_ref}]` |
| uncertainties | text |
| references_key* jsonb | `[[ref_id, sha256, role]]` 정렬. 확정 때 현재 키와 같아야 함 |
| references_key_hash*, values_hash* | 렌더 지문 입력 |
| parent_id | 이전 세트 |
| ai_call_id | NULL이면 사람 편집 |
| edited_fields | text[] |
| actor_user_id, at* | |

"현재 초안/확정본"은 `products`의 두 포인터. 이전 확정본은 행으로 남습니다.

### 2.4 단계 엔진

**generations** — 한 단계의 한 라운드.
| 열 | 설명 |
|---|---|
| id, project_id* | |
| stage* | `order｜copy｜image` (단계 정의 표의 키) |
| round* int | 단계별 1부터 |
| status* | `running｜designed｜completed｜failed｜waiting_retry` |
| depends_on* | 단계 지문(§3) |
| pod_version* | 생성 당시 POD 구조 버전 |
| parent_generation_id | 이전 라운드 |
| context jsonb | 재생성 맥락: 피드백 id, `generation_feedback`, reject 패턴 |
| diversity, rag, timing jsonb | 리포트 |
| created_at*, completed_at | |
| archived_at NULL(닫힘 1회), archived_reason | **보관 = 라운드 이력** |

UQ `(project_id, stage) WHERE archived_at IS NULL` — 단계마다 현재 생성은 최대 1개.
IX `(project_id, stage, round)`.

**variants** — 후보.
| 열 | 설명 |
|---|---|
| id, project_id*, generation_id* | FK `(generation_id, project_id)` |
| position* int | 0~2. 편집본도 같은 자리 |
| title*, strategy*, reason* | |
| payload* jsonb | order: `{order: [pod_id]}` / copy: `{subject, slots: {slot_key: text}}` / image: `{slots: {slot_key: {prompt, scene_spec, template}}}` |
| payload_hash* | 다음 단계 지문과 점수 `content_hash`의 입력 |
| edited_from_id | 단계 안 편집(F-17)이면 원래 후보 |
| edited_slots | text[] |
| ai_call_id | 마지막 성공 호출(모든 시도는 ai_calls에서 target으로 조회) |
| created_at*, replaced_at NULL(닫힘 1회) | |

UQ `(generation_id, position) WHERE replaced_at IS NULL`.

**images** — 이미지 1장 = 1행. 버전이 오르면 새 행.
| 열 | 설명 |
|---|---|
| id, project_id* | |
| variant_id / assembly_id | 둘 중 정확히 하나(CHECK). 조립에서 재생성한 이미지는 조립 소유(A3) |
| slot_key* | |
| version* int | 같은 (소유자, slot_key)에서 1부터 |
| status* | `pending｜running｜done｜failed｜waiting_retry｜stale` |
| blob_sha256 | 완료되면 채움. **이미지 파일 해시** |
| render_fingerprint* | 이미지 단위 지문(§3) |
| prompt_text | 실제 보낸 전체 문장(F-24) |
| scene_spec, reference_set jsonb | `[[ref_id, sha256, role]]` |
| regeneration_reason | ≤2500자 |
| auto_regenerations* int | |
| ai_call_id, duration_ms | |
| created_at*, superseded_at NULL(닫힘 1회), superseded_by | **이전 이미지 이력** |

UQ `(variant_id, slot_key) WHERE superseded_at IS NULL AND variant_id IS NOT NULL`, 조립 쪽도 같은 형태.
IX `(project_id, status)`.
`status`는 렌더 작업 중에만 바뀌는 상태 열이고, 완료 뒤에는 바꾸지 않습니다(`stale` 표시는 예외: 지문 불일치를 화면에 빨리 보이기 위한 캐시이며 판정은 항상 지문 비교로 함).

**image_reviews** (추가만) — `id, project_id*, image_id*, image_sha256*, rules_version*, model, status* pass|fail|uncertain|error, checks jsonb, summary, ai_call_id, at*, superseded_at NULL(닫힘 1회)`. UQ `(image_id) WHERE superseded_at IS NULL`.

**selections**
| 열 | 설명 |
|---|---|
| id, project_id*, stage*, generation_id*, variant_id* | |
| depends_on* | 선택 당시 단계 지문 |
| variant_payload_hash* | 선택한 후보 내용 |
| auto* bool | 고를 것이 없어서 시스템이 기록(POD 1개 등) |
| reviewer_name*, note*, actor_user_id | 검수자·이유 필수(F-18) |
| at* | |
| revoked_at NULL(닫힘 1회), revoked_reason | |

UQ `(project_id, stage) WHERE revoked_at IS NULL`.

**feedback** (추가만) — `id, project_id*, stage*, generation_id*, variant_id*, verdict* keep|revise|reject, keep, change, avoid(각 ≤1000), reviewer_name*, actor_user_id, at*`. 후보별 최신 행이 현재 피드백. IX `(generation_id, variant_id, at DESC)`.

### 2.5 조립

**assemblies** — `id, project_id*, selection_ids* jsonb {order, copy, image}, created_at*, reset_at NULL(닫힘 1회), reset_reason`. UQ `(project_id) WHERE reset_at IS NULL`. 생성 단계가 무효화될 때만 초기화(4.3).

**assembly_pods** — `PK(assembly_id, pod_id), project_id*, position*, mode* grid|free, layout*, overlay jsonb, free_layers jsonb, alt_text, links jsonb, updated_at*`.

**assembly_slots** — `PK(assembly_id, slot_key), project_id*, kind* copy|image`,
- copy: `text`, `original_text`(선택된 후보의 값), `from_variant_id`
- image: `image_id`(후보 이미지 또는 조립 소유 이미지) 또는 `upload_blob_sha256`, `original_image_id`, `crop`, `width_pct`
- `edited* bool`, `policy_issues jsonb`(그 자리에서 다시 돌린 F-13 결과), `updated_at*`

**assembly_edits** (추가만) — `id, project_id*, assembly_id*, target* (slot_key 또는 pod_id), field*, before jsonb, after jsonb, actor_user_id, reviewer_name, at*`. "누가·언제·무엇을". 원래 선택과의 차이는 `assembly_slots.original_*`와 현재 값으로 언제든 계산.

**readability_checks** (추가만) — `id, project_id*, assembly_id*, pod_id*, locale*, kind* computed|ai, input_hash*, warnings jsonb, ai_call_id, at*, superseded_at NULL`. UQ `(assembly_id, pod_id, locale, kind) WHERE superseded_at IS NULL`.

**pod_renders** (추가만) — 자유 배치 POD를 렌더링한 PNG(A5). `id, project_id*, assembly_id*, pod_id*, locale*, input_hash*, blob_sha256*, width*, height*, at*`. UQ `(assembly_id, pod_id, locale, input_hash)`. 내보낼 때 다시 렌더링하지 않고 이 파일을 씁니다.

### 2.6 번역

**translations** — `id, project_id*, assembly_id*, locale*, status* running|issues|clean, ai_fix_rounds* int, created_at*, archived_at NULL`. UQ `(project_id, locale) WHERE archived_at IS NULL`.

**translation_segments** — `id, project_id*, translation_id*, slot_key*, source_text*, source_hash*, text, status* ok|issue|fixed|stale, deterministic_issues jsonb, ai_issues jsonb, updated_at*`. UQ `(translation_id, slot_key)`. 구간 수정 이력은 `audit_events`(이전 값 포함).
조립 원문이 바뀌면 `source_hash` 불일치로 `stale` 판정(B5).

**translation_confirmations** — `id, project_id*, translation_id*, locale*, content_hash*, reviewer_name*, actor_user_id, at*, revoked_at NULL(닫힘 1회), revoked_reason`. UQ `(translation_id) WHERE revoked_at IS NULL`. 유효 조건: 행이 열려 있고 `content_hash` = 현재 언어별 텍스트 해시.

### 2.7 채점·확인·승인

**scores** (추가만) — `id, project_id*, target_kind* candidate|assembly, stage, variant_id, locale, content_hash*, rubric_id*, rubric_version*, rubric_content_hash*, model*, criteria* jsonb, total* numeric(5,2), ai_call_id*, at*`. IX `(project_id, target_kind, variant_id)`. "이전 버전 기준" = `content_hash` 또는 `rubric_version`이 현재와 다름.

**acknowledgements** — `id, project_id*, target_kind* product_check|readability|score|translation, target_ref* text, warning_hash*, reviewer_name*, actor_user_id, note, at*, revoked_at NULL(닫힘 1회), revoked_reason`. IX `(project_id, target_kind, target_ref)`.
유효 조건: 열려 있고 `warning_hash` = **지금 계산한** 경고 해시. 경고가 바뀌면 쓰기 없이 자동으로 무효(R-14).

**final_approvals** — `id, project_id*, reviewer_name*, actor_user_id, checks* jsonb {facts, copy, images, legal}, acknowledgement_ids* uuid[], selection_ids* uuid[], image_hashes* jsonb {image_id: sha256}, content_hashes* jsonb {locale: html_sha256}, at*, invalidated_at NULL(닫힘 1회), invalidated_reason`. UQ `(project_id) WHERE invalidated_at IS NULL`.

### 2.8 작업

**jobs**
| 열 | 설명 |
|---|---|
| id, project_id*, owner_id* | |
| kind* | `generate｜render｜check_image｜regenerate_image｜crawl｜translate｜score｜readability` |
| stage, operation, targets jsonb | targets: `[[variant_id, slot_key]]`. `payload` jsonb: 작업 입력(예: `generation_id`) |
| status* | `queued｜running｜completed｜failed｜waiting_retry｜cancelled` |
| token* uuid | 작업 토큰. 체크포인트마다 비교 |
| input_fingerprint* | 시작 시 지문. 체크포인트마다 비교 → 다르면 "작업 입력이 변경되었습니다." |
| locks_project* bool | true면 실행 중 프로젝트 변경 요청 거부(4.4). 가독성 AI 검사 등은 false(B2) |
| message, progress jsonb `{done, total}` | |
| lease_owner, lease_expires_at | 워커 임대. 만료 = 워커가 죽었거나 재시작 |
| run_after, attempts* | |
| error_code, error_message(≤400, 검증된 한국어 문장만) | |
| created_at*, started_at, finished_at | |

UQ `(project_id) WHERE status IN ('queued','running') AND locks_project` — 프로젝트당 잠그는 작업은 1개.
IX `(status, run_after)` — 큐 소비(`FOR UPDATE SKIP LOCKED`).

**job_steps** — `PK(job_id, step_key), project_id*, status* done|failed, result_ref, at*`. 체크포인트. 이미지 작업의 step_key = `render:{variant_id}:{slot_key}`, `check:{image_id}`. 재개하면 done인 단계를 건너뜁니다.

### 2.9 감사 로그

**audit_events** (추가만, DB가 강제)
| 열 | 설명 |
|---|---|
| id | bigint identity PK |
| project_id | NULL 가능(계정 이벤트) |
| owner_id* | |
| actor_user_id | 시스템 이벤트면 NULL |
| event* | 7장 이벤트 이름 |
| at* | `DEFAULT now()` UTC |
| payload* jsonb | 이전 값·사유·관련 id |

IX `(project_id, id)`, IX `(project_id, event, id)`.
- 트리거: `BEFORE UPDATE OR DELETE OR TRUNCATE` → 예외.
- 권한: 앱 DB 역할에 `INSERT, SELECT`만 부여(`UPDATE, DELETE, TRUNCATE` 회수). 마이그레이션 역할과 분리.
- `ai_calls`, `feedback`, `scores`, `rubric_versions`, `assembly_edits`, `pod_structure_versions`, `product_feature_sets`, `image_reviews`, `readability_checks`, `pod_renders`도 같은 "추가만" 트리거를 붙입니다. 닫힘 열이 있는 테이블은 "닫힘 1회" 트리거로 그 열만 한 번 채울 수 있게 합니다.

---

## 3. 의존성 지문

두 층으로 나눕니다(A1).

| 지문 | 입력 | 저장 위치 |
|---|---|---|
| **단계 지문** order | `brief_hash`, POD 구조 `content_hash` | `generations.depends_on`, `selections.depends_on` |
| copy | 위 + order 선택의 `variant_payload_hash` (순서 단계 건너뛰면 자동 선택) | 〃 |
| image (연출) | 위 + copy 선택 해시 + 이미지 모드 + 오버레이 배치 위치(R-08) + **POD 연출 레퍼런스 키 전체** | 〃 |
| **렌더 지문** (이미지 1장) | 그 슬롯의 `{prompt, scene_spec}` 해시 + POD에 연결된 제품들의 `references_key_hash`·확정 `values_hash` + 연출 레퍼런스 키(그 POD) + 재생성 사유 | `images.render_fingerprint` |

- 단계 지문에 제품 입력이 없으므로 제품 특징·레퍼런스가 바뀌어도 프롬프트(연출)는 만료되지 않습니다. 해당 제품이 연결된 이미지만 렌더 지문이 달라져 `stale`이 됩니다.
- image 선택의 유효 조건: 단계 지문 일치 **그리고** 선택 후보의 모든 이미지 슬롯에 `done`이고 렌더 지문이 일치하는 이미지가 있음.
- 계산은 `packages/domain`의 순수 함수(입력: 프로젝트 스냅샷 → 출력: 지문). DB 의존 없음.

---

## 4. 무효화 매트릭스 → 실행 계획

무효화는 순수 함수 `planInvalidation(change, snapshot) → Op[]`가 만들고, 저장소가 한 트랜잭션에서 적용합니다. 9장 각 행은 이 함수의 테스트 케이스 하나입니다.

| 9장 행 | 만들어지는 작업(Op) |
|---|---|
| 브리프·POD 구조 저장 | 모든 단계 `archiveGeneration` + `revokeSelection` · `resetAssembly` · `archiveTranslations` · `invalidateFinal` (점수는 해시 비교로 자동 "이전 버전") |
| 단계 재생성(stage S) | S부터 끝까지 archive + revoke · resetAssembly · archiveTranslations · invalidateFinal |
| 단계 선택(S) | S 다음 단계부터 archive + revoke · resetAssembly · archiveTranslations · invalidateFinal |
| 선택된 후보 편집 | S 선택 revoke · S 다음부터 archive + revoke · reset · archiveTranslations · invalidateFinal |
| 선택 안 된 후보 편집 | (없음) |
| 제품 P 레퍼런스 변경 | P 초안 포인터 해제 · P 연결 이미지 `markStale` · image 선택 revoke(선택 후보에 해당 이미지가 있을 때) · image `context` 초기화 · 조립 이미지 슬롯 중 해당 이미지 참조 해제 · invalidateFinal |
| POD 연출 레퍼런스 변경 | image archive + revoke · image context·작업 초기화 · resetAssembly · archiveTranslations · invalidateFinal |
| 제품 P 특징 확정(값 변경) | P 연결 이미지 markStale · (위와 같은 조건의) image 선택 revoke · context 초기화 · 조립 이미지 슬롯 참조 해제(A2) · invalidateFinal |
| 이미지 프롬프트 편집 | (없음) — designed 상태에서만 허용 |
| 이미지 재검사 | 해당 `image_reviews` supersede · 관련 acknowledgement revoke · invalidateFinal |
| 이미지 재생성(이미지 단계) | 이미지 선택 revoke · 관련 ack revoke · invalidateFinal |
| 조립 수정·배치 변경 | 바뀐 텍스트를 쓰는 모든 언어의 확인 revoke · 관련 readability supersede · 관련 ack revoke · invalidateFinal |
| 번역 수정(언어 L) | L 확인 revoke · invalidateFinal |
| 언어 설정 변경 | 빠진 언어 archiveTranslations · invalidateFinal |
| 채점 기준 변경 | (없음) — 해시 비교로 자동 "이전 버전" |
| 경고 확인 | (없음) |

`invalidateFinal`은 항상 `final_invalidated` 감사 이벤트(사유 포함)를 함께 남깁니다.

---

## 5. 저장과 동시성

- 변경 요청 1건 = 트랜잭션 1개: `SELECT … FROM projects WHERE id=$1 AND owner_id=$2 FOR UPDATE` (없으면 404) → 잠그는 작업이 있으면 409 "AI 생성 중입니다. 완료 후 다시 시도하세요." → `expected_revision` 확인 → 쓰기 → `revision+1` → 감사 이벤트 → 커밋. 중간에 실패하면 전부 롤백되므로 깨진 상태가 남지 않습니다.
- AI 호출은 트랜잭션 밖(워커). 결과를 저장할 때 다시 잠그고 `job.token`과 `input_fingerprint`를 비교, 다르면 결과를 버리고 실패 처리.
- 이미지 1장 = 짧은 트랜잭션 1개(이미지 행 + `job_steps` + `ai_calls`) → 1장 단위 체크포인트.
- 재시작 복구: 워커 시작 시와 프로젝트 조회 시, `status='running'`이고 임대가 만료된 작업을 `waiting_retry`("서버가 재시작되었습니다. 저장된 작업을 재개하세요.")로 바꾸고, 이미지 작업이면 해당 `generations.status`도 `waiting_retry`.
- 429는 `waiting_retry`, 그 밖은 `failed` + `job_failed` 감사 이벤트(≤400자).

---

## 6. 요구사항 대응표

| 요구 | 설계에서 만족하는 곳 |
|---|---|
| 감사 로그 추가만, 시각 `at`(UTC) (7장) | `audit_events` 트리거 + 앱 역할 권한 회수, `at timestamptz DEFAULT now()`. 추가만 하는 다른 기록 테이블도 같은 트리거와 `at` |
| 단계별 생성 결과·선택, 이전 라운드 보관, 의존성 지문 (4.2, 4.3) | `generations`(`round`, `archived_at`, `depends_on`) · `variants` · `selections`(`depends_on`, `revoked_at`) · 현재 1개 부분 유니크 인덱스 · §3 지문 |
| 과금된 모든 AI 호출 출처, 검증 실패 포함 (4.7) | `ai_calls`(`outcome=invalid` 포함, `attempt`, `target_*`), 프로젝트 전 호출은 `owner_id`로 |
| 이미지 해시·버전·이전 이력 (F-24) | `images.blob_sha256`, `version`, `superseded_at/by` 행 체인, `prompt_text`, `reference_set` |
| 확정 특징·레퍼런스 키·제품별 무효화 범위 (R-04, 9장) | `product_feature_sets`(`references_key`, `values_hash`, `phase`) + `products.confirmed_feature_set_id` · 렌더 지문(§3) · §4 제품 행 |
| 조립 수정과 원래 선택의 차이 (R-10) | `assembly_slots.original_*` + 현재 값 · `assembly_edits`(before/after, 누가, `at`) |
| 경고 확인 기록·경고 해시, 바뀌면 무효 (R-14) | `acknowledgements.warning_hash` vs 현재 계산 해시, `revoked_at` |
| 점수에 기준 버전·내용 해시 (R-07) | `scores.rubric_version`, `rubric_content_hash`, `content_hash` · 불변 `rubric_versions` |
| 언어별 번역 구간·검증 결과·사람 확인 (R-15) | `translation_segments`(`deterministic_issues`, `ai_issues`, `source_hash`) · `translation_confirmations`(`content_hash`) |
| 최종 승인 때 언어별 HTML 해시, 내보낼 때 재비교 (F-35) | `final_approvals.content_hashes`, `image_hashes` · 결정적 HTML + `pod_renders` 고정 파일 |
| 프로젝트 소유권, 남에게 404 (F-04) | `projects.owner_id` · 모든 하위 행 `project_id` + 복합 FK · 모든 접근은 `owner_id` 조건 조회 후 없으면 404 · 파일은 참조 행 경유 |
| 작업 상태·재시작 복구·이미지 1장 체크포인트 (4.5, 4.6) | `jobs`(`status`, `token`, `input_fingerprint`, 임대) · `job_steps` · `images` 1장 1트랜잭션 · §5 복구 |

---

## 7. 3장 초안과 달라진 점

| # | 3장 | 이 설계 | 이유 |
|---|---|---|---|
| 1 | 프로젝트 하나 = JSON 문서 하나 | 테이블로 정규화, 단계별 내용만 JSONB | 다중 사용자·부분 갱신·인덱스(11장 #7) |
| 2 | `stages`·`selections`·`rounds` 따로 | `generations`에 `archived_at`. 라운드 = 보관된 생성 | 보관할 때 복사가 없어 원자성이 쉬움 |
| 3 | `history[]` 배열 | `audit_events` 테이블, DB가 수정·삭제 차단 | "추가만"을 코드 규칙이 아니라 DB가 강제 |
| 4 | `provenance`·`attempts`를 결과에 내장 | `ai_calls` 계정 단위 테이블 | 프로젝트 전 호출·실패 호출·비용 집계(F-43)를 한 곳에서 |
| 5 | `features: {draft, approved}` | 불변 `product_feature_sets` 행 + 포인터 2개 | 이전 확정본·편집 이력 보존 |
| 6 | 이미지 안에 `image_history` | `images` 행 체인(`superseded_by`) | 1장 단위 체크포인트와 조회 |
| 7 | `job` 필드 1개 | `jobs` + `job_steps`, 임대(lease) | 별도 워커 프로세스, 재시작 판정 |
| 8 | `pods` 배열 | `pod_structure_versions` 스냅샷 + 펼친 `slots` | 보관된 라운드가 당시 구조를 참조, 반복 카드 주소(A6) |
| 9 | `assembly` 문서 하나 | `assemblies`·`assembly_pods`·`assembly_slots`·`assembly_edits` | 슬롯 단위 차이 기록과 번역 구간 연결 |
| 10 | 이미지 단계 지문 하나 | 단계 지문 + 이미지별 렌더 지문 | 제품별 부분 무효화(A1) |
| 11 | 조립 이미지 = 후보 이미지 지정만 | 조립 소유 이미지 허용 | 조립 재생성이 앞 단계를 무효화하지 않게(A3) |
| 12 | 자유 배치 렌더링 저장 위치 없음 | `pod_renders` | 승인·내보내기 해시 재현성(A5) |
| 13 | `reviewer` 하나 | `reviewer_name` + `actor_user_id` | 화면 검수자 이름과 계정이 다름(B6) |
| 14 | `Score`에 기준 버전만 | `rubric_content_hash` 추가, 기준 버전 불변 | 같은 버전 번호의 내용 변경 방지 |
| 15 | `Translation.confirmed_by` | `translation_confirmations` 별도 행 | 확인 취소 이력 보존 |
| 16 | `FinalApproval.status` | `invalidated_at` + 사유, `image_hashes` 추가 | 취소 사유 표시, 이미지 무결성 재검사 |
| 17 | `Source`가 프로젝트 안에 | `project_sources` 추가만 | 수집 출처 이력 |
| 18 | 레퍼런스 `path` | `blobs` 해시 주소 + 참조 행 `removed_at` | 중복 거부, 보관 라운드 참조, 파일 경로 노출 없음 |

---

## 8. API 형태 (1·2단계 범위)

- 기본 경로 `/api`. 하위 경로 배포 시 `BASE_PATH` 접두.
- 읽기 `GET`, 변경 `POST`(Origin 검사). 변경 요청 본문에 `expected_revision`(선택). 응답은 항상 갱신된 **프로젝트 뷰**(서버가 계산한 판정 포함: 단계별 `available/expired/blocked_reason`, 승인 가능 여부와 남은 항목).
- 작업 시작은 `202 {project, job}`. 진행은 `GET /api/projects/{id}` 폴링.
- 오류는 `{error: "한국어 메시지", code?}`. 400 입력·순서 위반 · 401 미인증 · 403 Origin · 404 없음/남의 것 · 409 작업 중·revision 충돌·중복 · 413 본문 초과 · 429 · 503(제공자·수집 실패 포함. Cloudflare가 원 서버의 502·504를 자기 오류 페이지로 바꾸므로 502는 쓰지 않음).
- 1·2단계 경로:
  - `POST /api/auth/signup|login|logout|check-nickname`, `GET /api/auth/me`
  - `GET|POST /api/projects`, `GET /api/projects/{id}`
  - `POST /api/projects/{id}/generate` (2단계에서는 AI 대신 테스트용 생성기 주입), `/select`, `/jobs/{jobId}/resume`
  - `GET /api/projects/{id}/history`

---

## 9. 구현하면서 더한 것 (1·2단계)

| 항목 | 내용 | 이유 |
|---|---|---|
| `products.key` | 프로젝트 안에서 고유한 짧은 키. POD 구조(`pods[].products`)는 uuid 대신 이 키로 제품을 연결 | 프로젝트를 만드는 요청 안에서 제품과 POD를 함께 보내야 해서, 아직 없는 uuid로는 연결할 수 없음 |
| `jobs.payload` | 작업 입력(`generation_id` 등) | 작업 종류마다 다른 입력을 열 추가 없이 담기 위해 |
| 감사 이벤트 `project_created` | 7장 목록에 없던 이벤트 | 프로젝트 기록의 시작점. 7장의 다른 이벤트는 그대로 |
| 단계 지문에 원문·베이스 언어 포함 (3단계) | §3 단계 지문 입력에 `[source_locale, base_locale]` 추가 | 원문·베이스 언어 변경은 구조 변경처럼 모든 단계를 무효화(사용자 결정 2026-11-30). 무효화 변경 종류 `base_locale_changed` 추가 |
| `PodTemplate.layout_hint` (3단계) | POD 구조에 처음 배치(R-12) 값 | 예제·프리셋이 "배치까지 채운" 프로젝트를 만들 수 있게(R-05). 조립을 처음 만들 때 씀 |
| 예제 프로젝트 채점 기준 | 계정에 프리셋 채점 기준을 1개 만들어 재사용(`rubrics.preset_key`) | R-05 "채점 기준이 채워진" 예제. 채점 사용은 기본값대로 꺼짐 |
| `rag_documents` (11단계) | 과거 승인 검색(F-14) 색인. 소유자·원본 프로젝트·`kind`(approved/caution)·단계·로케일·페르소나·`source_ref`(selection:/feedback:)·내용·내용 해시·임베딩(JSONB 숫자 배열)·모델. 닫힘 1회(`retired_at`), 활성 행은 `(owner_id, source_ref, content_hash)` 유일 | 원본(선택·피드백)과 내용 해시로 비교해 바뀐 문서만 임베딩. 생성 작업 안에서만 동기화하고, 원본이 사라지거나 임베딩 모델이 바뀌면 닫음. 문서 수가 적어 코사인은 앱에서 계산(pgvector 미사용) |
| `generations.rag` 내용 (11단계) | `{mode, arms, examples[{id,kind,score}], indexed, retired, embed_calls, skipped}` | ab 배정은 화면에 보이지 않고 F-44 리포트에서만 씀 |
| `source_collections` (3b단계) | URL 수집 결과를 계정 단위로 추가만 저장하고 `project_sources.collection_id`로 연결 | 수집 초안은 "저장 안 함"(R-03)이지만, 확정할 때 출처(robots 확인 시각·AI 호출)와 사진 후보를 서버가 다시 확인해야 함(임의 주소로 사진을 받지 않도록). 브라우저가 보낸 값을 믿지 않으려고 서버에 남김 |
| 카피 `max_length` 기본값 (2026-12-01) | 원문 길이 → 원문 길이의 1.3배·최소 +4자 | 원문 길이 그대로면 짧은 칸은 원문을 베끼는 것 말고 쓸 수 없어 후보가 서로 같아지고 생성이 실패함(사용자 결정) |
| `projects.rag_mode` 변경 | 설정 API로 바꾸며 단계 지문에 넣지 않음(무효화 없음) | 예시는 참고 자료일 뿐 입력 사실이 아님 |
