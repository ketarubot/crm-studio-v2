import { useQuery } from "@tanstack/react-query";
import { api } from "../api";

interface Stat {
  count: number;
  avg: number | null;
  p50: number | null;
  max: number | null;
}
interface Quality {
  scope: { projects: number };
  quality: {
    generations: number;
    generation_calls: number;
    validation_retries: number;
    duplicate_retries: number;
    diversity_retries: number;
    invalid_call_ratio: number | null;
    diversity: { measured: number; failed: number; avg_max_similarity: number | null };
    feedback: Record<string, number>;
    manual_edits: { in_stage: number; assembly: number };
    jobs: { total: number; failed: number; waiting_retry: number };
    image_checks: { flagged: number; acknowledged_ratio: number | null; regenerated_ratio: number | null };
    copy_policy_issues: number;
    scores: { count: number; buckets: Record<string, number> };
    translation_issues: number;
  };
  cost: {
    calls: number;
    duplicate_calls_skipped: number;
    priced: boolean;
    total_amount: number | null;
    models: { provider: string; model: string; calls: number; input_tokens: number; output_tokens: number; failed: number; amount: number | null }[];
  };
  speed: {
    generation_ms: Record<"order" | "copy" | "image", Stat>;
    image_render_ms: Stat;
    calls_ms: (Stat & { purpose: string; calls: number; input_tokens: number; output_tokens: number })[];
  };
}
interface AbV {
  generations: number;
  comparable: number;
  ragChosen: number;
  expectedRagChosen: number;
  pValue: number | null;
  selectionRate: { rag: number | null; base: number | null };
  rejectRate: { rag: number | null; base: number | null };
  retriesPerCandidate: { rag: number | null; base: number | null };
  decision: "keep" | "discard" | "hold";
  reasons: string[];
}

const pct = (v: number | null) => (v == null ? "없음" : `${Math.round(v * 1000) / 10}%`);
const ms = (v: number | null) => (v == null ? "없음" : v >= 1000 ? `${Math.round(v / 100) / 10}초` : `${v}ms`);
const num = (v: number) => v.toLocaleString("ko-KR");
const PURPOSE: Record<string, string> = { generate: "후보 생성", image: "이미지", check: "이미지 검사", score: "채점", translate: "번역", rag: "과거 승인 검색", suggest: "AI 수정 제안", features: "특징 채우기", readability: "가독성 검사" };
const DECISION = { keep: "유지", discard: "폐기", hold: "보류" };

/** 품질·비용·속도(F-43)와 RAG A/B(F-44). 읽기 전용, AI 호출 없음. */
export function ReportsPage() {
  const q = useQuery({ queryKey: ["report-quality"], queryFn: () => api.get<Quality>("/reports/quality") });
  const ab = useQuery({ queryKey: ["report-ab"], queryFn: () => api.get<AbV>("/reports/rag-ab") });
  const r = q.data;
  return (
    <main className="page-single report-page" aria-labelledby="report-title">
      <h1 id="report-title">리포트</h1>
      <p className="section-note">내 모든 프로젝트의 기록으로 계산합니다. 이 화면은 AI를 호출하지 않습니다.</p>
      {!r ? (
        <p role="status">불러오는 중입니다.</p>
      ) : (
        <>
          <section className="section" aria-labelledby="rep-q">
            <h2 id="rep-q">품질</h2>
            <dl className="report-grid">
              <dt>생성 묶음</dt>
              <dd className="num">{num(r.quality.generations)}개 (프로젝트 {r.scope.projects}개)</dd>
              <dt>검증 재시도</dt>
              <dd className="num">
                {num(r.quality.validation_retries)}번 · 중복 {num(r.quality.duplicate_retries)} · 다양성 {num(r.quality.diversity_retries)} (생성 호출 {num(r.quality.generation_calls)}번 중 실패 응답 {pct(r.quality.invalid_call_ratio)})
              </dd>
              <dt>다양성</dt>
              <dd className="num">
                측정 {r.quality.diversity.measured}, 기준 초과 {r.quality.diversity.failed}, 평균 최대 유사도 {r.quality.diversity.avg_max_similarity ?? "없음"}
              </dd>
              <dt>피드백 판정</dt>
              <dd className="num">
                방향 유지 {r.quality.feedback.keep ?? 0} · 수정 요청 {r.quality.feedback.revise ?? 0} · 반려 {r.quality.feedback.reject ?? 0}
              </dd>
              <dt>사람이 고친 횟수</dt>
              <dd className="num">
                단계 안 {r.quality.manual_edits.in_stage} · 조립 {r.quality.manual_edits.assembly}
              </dd>
              <dt>작업</dt>
              <dd className="num">
                {r.quality.jobs.total}개 중 실패 {r.quality.jobs.failed}, 재개 대기 {r.quality.jobs.waiting_retry}
              </dd>
              <dt>AI 검사 실패·오류 이미지</dt>
              <dd className="num">
                {r.quality.image_checks.flagged}장 · 확인함으로 넘김 {pct(r.quality.image_checks.acknowledged_ratio)} · 재생성 {pct(r.quality.image_checks.regenerated_ratio)}
              </dd>
              <dt>조립 카피 정책 문제</dt>
              <dd className="num">{r.quality.copy_policy_issues}건</dd>
              <dt>점수 분포</dt>
              <dd className="num">
                {r.quality.scores.count}건 ·{" "}
                {Object.entries(r.quality.scores.buckets)
                  .map(([k, v]) => `${k}점 ${v}`)
                  .join(" · ")}
              </dd>
              <dt>번역 검증 문제</dt>
              <dd className="num">{r.quality.translation_issues}건</dd>
            </dl>
          </section>
          <section className="section" aria-labelledby="rep-c">
            <h2 id="rep-c">비용</h2>
            <p className="section-note">
              호출 {num(r.cost.calls)}번{r.cost.duplicate_calls_skipped ? ` (복제 프로젝트의 같은 응답 ${r.cost.duplicate_calls_skipped}건은 한 번만 셈)` : ""}.{" "}
              {r.cost.priced ? `단가표 기준 합계 ${r.cost.total_amount}` : "단가표가 설정되어 있지 않아 금액은 계산하지 않았습니다(관리자 설정)."}
            </p>
            <table className="report-table">
              <thead>
                <tr>
                  <th scope="col">모델</th>
                  <th scope="col">호출</th>
                  <th scope="col">실패</th>
                  <th scope="col">입력 토큰</th>
                  <th scope="col">출력 토큰</th>
                  {r.cost.priced && <th scope="col">금액</th>}
                </tr>
              </thead>
              <tbody>
                {r.cost.models.map((m) => (
                  <tr key={m.model}>
                    <th scope="row">
                      {m.model} <span className="muted small">{m.provider}</span>
                    </th>
                    <td className="num">{num(m.calls)}</td>
                    <td className="num">{num(m.failed)}</td>
                    <td className="num">{num(m.input_tokens)}</td>
                    <td className="num">{num(m.output_tokens)}</td>
                    {r.cost.priced && <td className="num">{m.amount ?? "단가 없음"}</td>}
                  </tr>
                ))}
                {r.cost.models.length === 0 && (
                  <tr>
                    <td colSpan={6} className="muted">
                      기록된 AI 호출이 없습니다.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
          <section className="section" aria-labelledby="rep-s">
            <h2 id="rep-s">속도</h2>
            <dl className="report-grid">
              {(["order", "copy", "image"] as const).map((s) => (
                <div key={s} className="contents">
                  <dt>{{ order: "순서", copy: "카피", image: "이미지 연출" }[s]} 생성</dt>
                  <dd className="num">
                    {r.speed.generation_ms[s].count}번 · 평균 {ms(r.speed.generation_ms[s].avg)} · 중앙값 {ms(r.speed.generation_ms[s].p50)} · 최대 {ms(r.speed.generation_ms[s].max)}
                  </dd>
                </div>
              ))}
              <dt>이미지 1장</dt>
              <dd className="num">
                {r.speed.image_render_ms.count}장 · 평균 {ms(r.speed.image_render_ms.avg)} · 최대 {ms(r.speed.image_render_ms.max)}
              </dd>
            </dl>
            <table className="report-table">
              <thead>
                <tr>
                  <th scope="col">용도</th>
                  <th scope="col">호출</th>
                  <th scope="col">평균</th>
                  <th scope="col">중앙값</th>
                  <th scope="col">최대</th>
                </tr>
              </thead>
              <tbody>
                {r.speed.calls_ms.map((c) => (
                  <tr key={c.purpose}>
                    <th scope="row">{PURPOSE[c.purpose] ?? c.purpose}</th>
                    <td className="num">{num(c.calls)}</td>
                    <td className="num">{ms(c.avg)}</td>
                    <td className="num">{ms(c.p50)}</td>
                    <td className="num">{ms(c.max)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}
      <section className="section" aria-labelledby="rep-ab">
        <h2 id="rep-ab">과거 승인 검색 A/B</h2>
        {!ab.data ? (
          <p role="status">불러오는 중입니다.</p>
        ) : ab.data.generations === 0 ? (
          <p className="empty">A/B로 생성한 묶음이 없습니다. 설정·자료에서 과거 승인 검색을 "일부 후보에만 넣어 비교"로 바꾸면 기록이 쌓입니다.</p>
        ) : (
          <>
            <p className={`notice ${ab.data.decision === "keep" ? "notice-ok" : "notice-caution"}`}>
              판정: <strong>{DECISION[ab.data.decision]}</strong>. {ab.data.reasons.join(" ")}
            </p>
            <table className="report-table">
              <thead>
                <tr>
                  <th scope="col">지표</th>
                  <th scope="col">예시 넣음</th>
                  <th scope="col">예시 없음</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">자리당 선택률</th>
                  <td className="num">{pct(ab.data.selectionRate.rag)}</td>
                  <td className="num">{pct(ab.data.selectionRate.base)}</td>
                </tr>
                <tr>
                  <th scope="row">반려율</th>
                  <td className="num">{pct(ab.data.rejectRate.rag)}</td>
                  <td className="num">{pct(ab.data.rejectRate.base)}</td>
                </tr>
                <tr>
                  <th scope="row">후보당 다양성 재시도</th>
                  <td className="num">{ab.data.retriesPerCandidate.rag ?? "없음"}</td>
                  <td className="num">{ab.data.retriesPerCandidate.base ?? "없음"}</td>
                </tr>
              </tbody>
            </table>
            <p className="section-note">
              비교 가능한 선택 {ab.data.comparable}건 중 예시를 넣은 후보를 고른 것 {ab.data.ragChosen}건(우연이라면 {ab.data.expectedRagChosen}건), 단측 p={ab.data.pValue ?? "없음"}. 유지 조건: 30건 이상, p&lt;0.05, 반려율 악화 5%p 미만, 재시도 증가 없음.
            </p>
          </>
        )}
      </section>
    </main>
  );
}
