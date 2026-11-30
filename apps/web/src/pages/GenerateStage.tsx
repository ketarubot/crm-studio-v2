import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { COPY_ROLES, FIELD_HELP, checkCopy, isGeneratedCopySlot, textLength, type FlatSlot } from "@crm/domain";
import { api, ApiError } from "../api";
import { Confirm } from "../components/Confirm";
import { Field, useRequired } from "../components/Field";
import { StageGuide } from "../components/StageGuide";
import { useToast } from "../components/Toasts";
import { useDirty } from "../dirty";
import { ACTIVE_JOB } from "../hooks";
import { ImageCandidateContent, PromptGate, StaleBanner, galleryCount, useImageDetails } from "./ImageParts";
import { ScoreBox, useScoreAction, useScores, type ScoreV } from "../components/Scoring";
import { local } from "../store";
import type { ProjectView, RoundView, StageView, VariantView } from "../types";

type TextStage = "order" | "copy" | "image";
const LABEL: Record<TextStage, string> = { order: "순서", copy: "카피", image: "이미지" };
const NEXT: Record<TextStage, { key: string; label: string }> = { order: { key: "copy", label: "카피" }, copy: { key: "image", label: "이미지" }, image: { key: "assembly", label: "조립" } };
const LETTER = ["1안", "2안", "3안"];

interface FeedbackDraft {
  verdict: "" | "keep" | "revise" | "reject";
  keep: string;
  change: string;
  avoid: string;
}
const emptyFb: FeedbackDraft = { verdict: "", keep: "", change: "", avoid: "" };

function useRounds(projectId: string, stage: TextStage, genKey: string) {
  return useQuery({
    queryKey: ["rounds", projectId, stage, genKey],
    queryFn: () => api.get<{ rounds: RoundView[] }>(`/projects/${projectId}/rounds/${stage}`).then((r) => r.rounds),
  });
}

/** 경과 시간(1초 갱신, F-40) */
function useElapsed(since: string | null | undefined, active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return since ? Math.max(0, Math.round((now - new Date(since).getTime()) / 1000)) : 0;
}

function useProjectPost(p: ProjectView) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => api.post<{ project?: ProjectView }>(`/projects/${p.id}${path}`, body),
    onSuccess: (r) => {
      if (r.project) qc.setQueryData(["project", p.id], r.project);
      void qc.invalidateQueries({ queryKey: ["rounds", p.id] });
      void qc.invalidateQueries({ queryKey: ["projects"] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "요청을 처리하지 못했습니다."),
  });
}

export function GenerateStage({ p, stage }: { p: ProjectView; stage: TextStage }) {
  const st = p.stages.find((s) => s.stage === stage)!;
  const gen = st.generation;
  const rounds = useRounds(p.id, stage, `${gen?.id ?? "none"}:${gen?.status ?? ""}:${p.revision}`);
  const current = rounds.data?.find((r) => r.current);
  const toast = useToast();
  const post = useProjectPost(p);
  const job = p.job && p.job.stage === stage ? p.job : null;
  const running = !!job && ACTIVE_JOB.includes(job.status);
  const elapsed = useElapsed(job?.started_at ?? job?.created_at, running);
  const est = p.estimate.stages.find((s) => s.stage === stage)!;
  const details = useImageDetails(p);
  const scores = useScores(p);
  const scoreAction = useScoreAction(p);
  const gallery = stage === "image" ? galleryCount(p) : null;

  // 작업이 끝나면 총 소요 시간을 붙인 알림(F-40)
  const prevStatus = useRef(job?.status);
  useEffect(() => {
    const prev = prevStatus.current;
    prevStatus.current = job?.status;
    if (!job || !prev || !ACTIVE_JOB.includes(prev) || ACTIVE_JOB.includes(job.status)) return;
    const secs = job.finished_at && job.started_at ? Math.round((new Date(job.finished_at).getTime() - new Date(job.started_at).getTime()) / 1000) : null;
    if (job.status === "completed") toast.info(`${LABEL[stage]} 후보를 만들었습니다${secs !== null ? ` (${secs}초)` : ""}.`);
    else if (job.error) toast.error(job.error);
  }, [job, stage, toast]);

  // 후보별 피드백 초안(다시 렌더링해도 유지, F-42)
  const [fb, setFb] = useState<Record<string, FeedbackDraft>>({});
  const [reviewer, setReviewer] = useState(local.reviewer());
  const reviewerReq = useRequired("검수자 이름을 입력하세요.");
  const checkReviewer = () => reviewerReq.check(reviewer);
  const [regenNote, setRegenNote] = useState("");
  const [confirmRegen, setConfirmRegen] = useState(false);
  const { setDirty } = useDirty();
  const changedFb = Object.entries(fb).filter(([id, d]) => gen?.variants.some((v) => v.id === id) && (d.verdict || d.keep || d.change || d.avoid));
  useEffect(() => {
    setDirty(changedFb.length > 0);
    return () => setDirty(false);
  }, [changedFb.length, setDirty]);
  useEffect(() => setFb({}), [gen?.id]);

  const saveFeedback = async (): Promise<boolean> => {
    if (!changedFb.length) return true;
    if (!checkReviewer()) return false;
    const missing = changedFb.find(([, d]) => !d.verdict);
    if (missing) {
      toast.error("피드백을 남긴 후보는 판정(방향 유지·수정 요청·반려)을 골라야 합니다.");
      return false;
    }
    local.setReviewer(reviewer.trim());
    try {
      await post.mutateAsync({
        path: "/feedback",
        body: { stage, reviewer: reviewer.trim(), expected_revision: p.revision, items: changedFb.map(([variant_id, d]) => ({ variant_id, verdict: d.verdict, keep: d.keep, change: d.change, avoid: d.avoid })) },
      });
      setFb({});
      toast.info("피드백을 저장했습니다.");
      return true;
    } catch {
      return false;
    }
  };

  const generate = async () => {
    // 작성 중인 피드백을 먼저 저장(F-10 화면)
    if (!(await saveFeedback())) return;
    await post.mutateAsync({ path: "/generate", body: { stage, ...(regenNote.trim() ? { feedback: regenNote.trim() } : {}) } }).catch(() => undefined);
    setRegenNote("");
  };

  const canGenerate = !running && st.status !== "locked" && st.status !== "skipped";
  const hasResults = !!gen && gen.variants.length > 0;

  return (
    <>
      <div className="step-head">
        <h1 id="step-title">{LABEL[stage]}</h1>
        <p className="received">
          전달받은 데이터: POD {p.pods.length}개
          {stage === "copy" && p.stages[0]!.selection ? `, 선택된 순서(${p.stages[0]!.selection.auto ? "자동" : p.stages[0]!.selection.reviewer})` : ""}
        </p>
      </div>
      <StageGuide
        stage={stage}
        human={`AI가 만든 ${LABEL[stage]} 후보를 비교하고, 후보마다 피드백을 남기거나 직접 고친 뒤 하나를 고릅니다. 고르기 전에는 다음 단계로 가지 않습니다.`}
        ai={`전략이 다른 후보 ${est.candidates}개를 서로 독립적으로 만들고, 정책 검사와 다양성 검사를 통과할 때까지 최대 3라운드 다시 만듭니다.`}
        note={`텍스트 호출 ${est.textCalls.min}~${est.textCalls.max}회. 비용은 호출 수에 비례합니다.`}
      />

      {st.status === "locked" && <p className="notice notice-caution">{st.message}</p>}
      {st.status === "expired" && <p className="notice notice-caution">{st.message} 다시 만들면 이전 결과는 이력으로 이동합니다.</p>}

      {running && job && (
        <div className="notice notice-progress" role="status">
          <p>
            {job.message ?? "작업 중입니다."} <span className="num">{elapsed}초</span>
            {gallery && job.kind !== "generate" && <span className="num"> · 생성 이미지 {gallery.done}/{gallery.total}장</span>}
          </p>
        </div>
      )}
      {job?.status === "failed" && (
        <div className="notice notice-error" role="alert">
          <p>{job.error ?? job.message ?? "마지막 생성이 실패했습니다."}</p>
          <p className="muted">입력을 확인한 뒤 다시 만들 수 있습니다. 입력이 같으면 이전 재생성 맥락을 그대로 씁니다.</p>
        </div>
      )}
      {job?.status === "waiting_retry" && (
        <div className="notice notice-error">
          <p>{job.error ?? job.message}</p>
          <div className="actions">
            <button type="button" className="btn btn-primary" disabled={post.isPending} onClick={() => post.mutate({ path: `/jobs/${job.id}/resume`, body: {} })}>
              저장된 작업 재개
            </button>
          </div>
        </div>
      )}

      <section className="section generate-panel" aria-labelledby="gen-title">
        <h2 id="gen-title" className="sr-only">
          후보 만들기
        </h2>
        {hasResults && (
          <Field help={{ label: "재생성할 때 전할 의견", placeholder: "예: 전체적으로 더 짧게, 혜택을 앞에", help: "선택, 2000자 이하. 후보별 피드백과 함께 다음 생성에 들어갑니다." }}>
            {(f) => <textarea {...f} rows={2} maxLength={2000} value={regenNote} onChange={(e) => setRegenNote(e.target.value)} />}
          </Field>
        )}
        <div className="actions">
          {changedFb.length > 0 && <span className="muted">저장하지 않은 피드백 {changedFb.length}개는 생성 전에 저장됩니다.</span>}
          <button type="button" className="btn btn-primary" disabled={!canGenerate || post.isPending} onClick={() => (hasResults ? setConfirmRegen(true) : void generate())}>
            {hasResults ? "피드백 반영해 재생성" : `${LABEL[stage]} 후보 만들기`}
          </button>
        </div>
      </section>

      {gen && gen.variants.length > 0 && (
        <>
          <div className="round-head">
            <h2>
              {gen.round}라운드 후보
            </h2>
            {current && <RoundMeta r={current} />}
          </div>
          {current?.diversity && <DiversityLine d={current.diversity} />}
          {stage === "image" && gen.status === "designed" && <PromptGate p={p} reviewer={reviewer} checkReviewer={checkReviewer} disabled={running} />}
          {stage === "image" && gen.status === "completed" && <StaleBanner p={p} details={details.data} disabled={running} />}
          <Field help={FIELD_HELP.reviewer} required error={reviewerReq.error}>
            {(f) => (
              <input
                {...f}
                ref={reviewerReq.ref}
                maxLength={80}
                value={reviewer}
                onChange={(e) => {
                  reviewerReq.clear();
                  setReviewer(e.target.value);
                }}
                className="input-narrow"
              />
            )}
          </Field>
          <div className="candidates">
            {gen.variants.map((v) => (
              <CandidateColumn
                key={v.id}
                p={p}
                stage={stage}
                st={st}
                v={v}
                reviewer={reviewer}
                fb={fb[v.id] ?? emptyFb}
                onFb={(d) => setFb((all) => ({ ...all, [v.id]: d }))}
                disabled={running || gen.status !== "completed"}
                rememberReviewer={() => local.setReviewer(reviewer.trim())}
                checkReviewer={checkReviewer}
                details={details.data}
                busy={running}
                score={scores.data?.scores.find((x) => x.variant_id === v.id)}
                onScore={scores.data?.enabled && scores.data.rubric ? () => scoreAction.mutate({ kind: "candidate", variant_id: v.id }) : undefined}
                scoreBusy={scoreAction.isPending}
              />
            ))}
          </div>
          <div className="actions">
            <button type="button" className="btn" disabled={!changedFb.length || post.isPending} onClick={() => void saveFeedback()}>
              피드백 저장 {changedFb.length ? `(${changedFb.length})` : ""}
            </button>
          </div>
        </>
      )}

      {st.selection && (
        <div className="next-step">
          <p>
            {st.selection.auto ? "시스템이 순서를 자동으로 골랐습니다." : `${st.selection.reviewer}님이 ${LETTER[gen?.variants.find((v) => v.id === st.selection!.variant_id)?.position ?? 0]}을 골랐습니다: ${st.selection.note}`}
          </p>
          <Link to="/p/$id/$step" params={{ id: p.id, step: NEXT[stage].key }} className="btn btn-primary">
            다음 단계: {NEXT[stage].label}
          </Link>
        </div>
      )}

      {rounds.data && rounds.data.some((r) => !r.current) && <RoundHistory rounds={rounds.data.filter((r) => !r.current)} stage={stage} p={p} />}

      <Confirm
        open={confirmRegen}
        title="다시 만들까요?"
        confirmLabel="재생성"
        onCancel={() => setConfirmRegen(false)}
        onConfirm={() => {
          setConfirmRegen(false);
          void generate();
        }}
      >
        <p>이 단계의 선택과 이후 결과·최종 승인이 취소됩니다. 지금 후보는 이전 라운드 기록으로 남습니다.</p>
      </Confirm>
    </>
  );
}

function RoundMeta({ r }: { r: RoundView }) {
  const secs = r.timing?.duration_ms ? Math.round(r.timing.duration_ms / 1000) : null;
  return (
    <p className="round-meta">
      {secs !== null && `생성 ${secs}초, `}호출 {r.call_count}회{r.failed_call_count ? `(검증 실패 ${r.failed_call_count}회 포함)` : ""}
      {r.used_previous_feedback ? ", 이전 라운드 피드백 반영" : ""}
    </p>
  );
}

function DiversityLine({ d }: { d: NonNullable<RoundView["diversity"]> }) {
  return (
    <details className="diversity">
      <summary>
        {d.passed ? "후보끼리 충분히 다릅니다" : "서로 비슷한 후보가 있습니다"}
      </summary>
      <p className="muted">
        가장 비슷한 두 후보의 유사도 {d.max_similarity.toFixed(2)} (기준 {d.threshold.toFixed(2)} 이하, 값이 낮을수록 서로 다름). 지표: {d.metric}.
      </p>
      {d.note && <p className="muted">{d.note}</p>}
      <ul className="plain-list">
        {d.pairs.map((x) => (
          <li key={`${x.a}-${x.b}`} className="num">
            {LETTER[x.a]} ↔ {LETTER[x.b]}: {x.similarity.toFixed(2)}
          </li>
        ))}
      </ul>
    </details>
  );
}

// ───────── 후보 한 개 ─────────

function podLabel(p: ProjectView, id: string) {
  return p.pods.find((x) => x.id === id)?.label ?? id;
}

function OrderContent({ p, order }: { p: ProjectView; order: string[] }) {
  return (
    <ol className="order-list">
      {order.map((id) => (
        <li key={id}>
          {podLabel(p, id)}
          {p.pods.find((x) => x.id === id)?.locked_position && <span className="muted"> (고정)</span>}
        </li>
      ))}
    </ol>
  );
}

/** 후보 카드에서 어느 문구가 어느 슬롯인지 보여 주는 작은 라벨(예: "헤드라인 · 카드 2") */
function slotTag(s: FlatSlot): string {
  const role = COPY_ROLES.find((r) => r.key === s.role)?.label ?? "문구";
  return s.item_index > 0 ? `${role} · 카드 ${s.item_index + 1}` : role;
}

function CopyContent({ p, payload }: { p: ProjectView; payload: Record<string, unknown> }) {
  const slots = (payload.slots ?? {}) as Record<string, string>;
  return (
    <div className="copy-content">
      <p className="copy-subject">
        <span className="muted">메일 제목</span> {String(payload.subject ?? "")}
      </p>
      {p.pods.map((pod) => (
        <div key={pod.id} className="copy-pod">
          <h4>{pod.label}</h4>
          {p.slots
            .filter((s) => s.pod_id === pod.id && s.kind === "copy")
            .map((s) =>
              isGeneratedCopySlot(s) ? (
                <p key={s.slot_key} className={`copy-slot copy-${s.role}`}>
                  <span className="slot-tag">{slotTag(s)}</span>
                  {slots[s.slot_key] ?? ""}
                  <span className="count num">
                    {textLength(slots[s.slot_key] ?? "", p.settings.base_locale)}/{s.max_length}자
                  </span>
                </p>
              ) : (
                <p key={s.slot_key} className="copy-slot copy-fixed">
                  <span className="slot-tag">{slotTag(s)}</span>
                  {s.source_text}
                </p>
              ),
            )}
        </div>
      ))}
    </div>
  );
}

function CandidateColumn({
  p,
  stage,
  st,
  v,
  reviewer,
  fb,
  onFb,
  disabled,
  rememberReviewer,
  checkReviewer,
  details,
  busy,
  score,
  onScore,
  scoreBusy,
}: {
  p: ProjectView;
  stage: TextStage;
  st: StageView;
  v: VariantView;
  reviewer: string;
  fb: FeedbackDraft;
  onFb: (d: FeedbackDraft) => void;
  disabled: boolean;
  rememberReviewer: () => void;
  checkReviewer: () => boolean;
  details?: Parameters<typeof ImageCandidateContent>[0]["details"];
  busy?: boolean;
  score?: ScoreV;
  onScore?: () => void;
  scoreBusy?: boolean;
}) {
  const selected = st.selection?.variant_id === v.id;
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState("");
  const noteReq = useRequired("선택 이유를 입력하세요.");
  const [confirmSelect, setConfirmSelect] = useState(false);
  const post = useProjectPost(p);
  const laterResults = p.stages.some((s) => s.stage !== stage && s.generation && p.stages.findIndex((x) => x.stage === s.stage) > p.stages.findIndex((x) => x.stage === stage) && !s.selection?.auto);

  // 확인 대화상자를 띄우기 전에 필수 입력부터 칸에서 확인합니다.
  const canSelect = () => checkReviewer() && noteReq.check(note);
  const select = async () => {
    if (!canSelect()) return;
    rememberReviewer();
    await post.mutateAsync({ path: "/select", body: { stage, variant_id: v.id, reviewer: reviewer.trim(), note: note.trim(), expected_revision: p.revision } }).catch(() => undefined);
    setNote("");
  };

  return (
    <article className={`candidate${selected ? " candidate-selected" : ""}`} aria-labelledby={`${v.id}-t`} tabIndex={-1}>
      <header>
        <p className="candidate-no">
          {LETTER[v.position]}
          {selected && <span className="badge">선택됨</span>}
          {v.edited_from_id && <span className="badge badge-quiet">수정본</span>}
        </p>
        {/* 제목이 비었거나 "1안"처럼 번호와 같으면 전략 이름을 제목으로 씁니다(같은 말 반복 방지). */}
        {v.title.trim() && v.title.trim() !== LETTER[v.position] ? (
          <>
            <h3 id={`${v.id}-t`}>{v.title}</h3>
            <p className="muted">전략: {v.strategy}</p>
          </>
        ) : (
          <h3 id={`${v.id}-t`}>{v.strategy || LETTER[v.position]}</h3>
        )}
      </header>
      {stage === "order" ? (
        <OrderContent p={p} order={v.payload.order as string[]} />
      ) : stage === "copy" ? (
        <CopyContent p={p} payload={v.payload} />
      ) : (
        <ImageCandidateContent p={p} v={v} details={details} busy={!!busy} />
      )}
      <p className="candidate-reason">
        <span className="muted">제안 이유</span> {v.reason}
      </p>
      {(score || onScore) && <ScoreBox score={score} onScore={onScore} busy={scoreBusy} onImportLow={(text) => onFb({ ...fb, verdict: fb.verdict || "revise", change: [fb.change, text].filter(Boolean).join("\n") })} />}

      {stage !== "image" &&
        (editing ? (
          <CandidateEditor p={p} stage={stage} v={v} selected={selected} onDone={() => setEditing(false)} />
        ) : (
          <button type="button" className="btn-text" disabled={disabled} onClick={() => setEditing(true)}>
            이 후보 고치기
          </button>
        ))}

      <fieldset className="feedback" disabled={disabled}>
        <legend>피드백</legend>
        <div className="choice-row">
          {(
            [
              ["keep", "방향 유지"],
              ["revise", "수정 요청"],
              ["reject", "반려"],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="choice">
              <input type="radio" name={`verdict-${v.id}`} checked={fb.verdict === k} onChange={() => onFb({ ...fb, verdict: k })} />
              <span>{label}</span>
            </label>
          ))}
        </div>
        {!(fb.verdict || fb.keep || fb.change || fb.avoid) && <p className="field-help">판정을 고르면 유지할 점·바꿀 점·피할 점을 적을 수 있습니다.</p>}
        {(fb.verdict || fb.keep || fb.change || fb.avoid) && (["keep", "change", "avoid"] as const).map((k) => (
          <Field key={k} help={{ label: { keep: "유지할 점", change: "바꿀 점", avoid: "피할 점" }[k], help: "선택, 1000자 이하." }}>
            {(f) => <textarea {...f} rows={1} maxLength={1000} value={fb[k]} onChange={(e) => onFb({ ...fb, [k]: e.target.value })} />}
          </Field>
        ))}
      </fieldset>

      {!selected && (
        <div className="select-box">
          <Field help={{ label: "선택 이유", placeholder: "예: 혜택이 앞에 있어 바로 이해됨", help: "필수, 1000자 이하. 선택 기록에 남습니다." }} required error={noteReq.error}>
            {(f) => (
              <input
                {...f}
                ref={noteReq.ref}
                maxLength={1000}
                value={note}
                onChange={(e) => {
                  noteReq.clear();
                  setNote(e.target.value);
                }}
                disabled={disabled}
              />
            )}
          </Field>
          <button type="button" className="btn btn-primary" disabled={disabled || post.isPending} onClick={() => canSelect() && (laterResults || st.selection ? setConfirmSelect(true) : void select())}>
            {LETTER[v.position]} 선택
          </button>
        </div>
      )}
      <Confirm
        open={confirmSelect}
        title={`${LETTER[v.position]}을 고를까요?`}
        confirmLabel="선택"
        onCancel={() => setConfirmSelect(false)}
        onConfirm={() => {
          setConfirmSelect(false);
          void select();
        }}
      >
        <p>이후 단계 결과는 이력으로 이동하고 최종 승인이 취소됩니다.</p>
      </Confirm>
    </article>
  );
}

// ───────── 단계 안 편집(F-17) ─────────

function CandidateEditor({ p, stage, v, selected, onDone }: { p: ProjectView; stage: "order" | "copy"; v: VariantView; selected: boolean; onDone: () => void }) {
  const [order, setOrder] = useState<string[]>(() => (v.payload.order as string[]) ?? []);
  const [subject, setSubject] = useState(String(v.payload.subject ?? ""));
  const [slots, setSlots] = useState<Record<string, string>>(() => ({ ...((v.payload.slots ?? {}) as Record<string, string>) }));
  const [instruction, setInstruction] = useState("");
  const [confirm, setConfirm] = useState(false);
  const post = useProjectPost(p);
  const toast = useToast();
  const editable = p.slots.filter(isGeneratedCopySlot);
  const names = p.products.map((x) => x.name);
  const sourcesOf = (s: FlatSlot) => p.slots.filter((x) => x.pod_id === s.pod_id && x.kind === "copy" && x.source_text).map((x) => x.source_text!);

  const suggest = useMutation({
    mutationFn: () => api.post<{ payload: Record<string, unknown> }>(`/projects/${p.id}/suggest-candidate`, { stage, variant_id: v.id, instruction }),
    onSuccess: (r) => {
      if (stage === "order") setOrder(r.payload.order as string[]);
      else {
        setSubject(String(r.payload.subject ?? ""));
        setSlots((cur) => ({ ...cur, ...((r.payload.slots ?? {}) as Record<string, string>) }));
      }
      toast.info("AI 제안을 입력란에 채웠습니다. 확인한 뒤 저장하세요.");
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "AI 수정 제안을 받지 못했습니다."),
  });

  const move = (i: number, d: -1 | 1) => {
    const locked = (id: string) => p.pods.find((x) => x.id === id)?.locked_position;
    let j = i + d;
    while (j >= 0 && j < order.length && locked(order[j]!)) j += d;
    if (j < 0 || j >= order.length || locked(order[i]!)) return;
    const next = [...order];
    [next[i], next[j]] = [next[j]!, next[i]!];
    setOrder(next);
  };

  const payload = stage === "order" ? { order } : { subject, slots: Object.fromEntries(editable.map((s) => [s.slot_key, slots[s.slot_key] ?? ""])) };
  const save = async () => {
    try {
      await post.mutateAsync({ path: "/edit-candidate", body: { stage, variant_id: v.id, payload, expected_revision: p.revision } });
      toast.info("수정본을 저장했습니다.");
      onDone();
    } catch {
      /* 오류 알림은 useProjectPost가 띄움 */
    }
  };

  return (
    <div className="editor">
      {stage === "order" ? (
        <ol className="order-edit">
          {order.map((id, i) => {
            const locked = p.pods.find((x) => x.id === id)?.locked_position;
            return (
              <li key={id}>
                <span>
                  {podLabel(p, id)}
                  {locked && <span className="muted"> (고정)</span>}
                </span>
                {!locked && (
                  <span className="order-tools">
                    <button type="button" className="btn-text" onClick={() => move(i, -1)} aria-label={`${podLabel(p, id)} 위로`}>
                      위로
                    </button>
                    <button type="button" className="btn-text" onClick={() => move(i, 1)} aria-label={`${podLabel(p, id)} 아래로`}>
                      아래로
                    </button>
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      ) : (
        <>
          <Field help={{ label: "메일 제목", help: "150자 이하, 한 줄." }} error={checkCopy({ text: subject, role: "subject", locale: p.settings.base_locale, sources: p.slots.filter((s) => s.source_text).map((s) => s.source_text!), productNames: names })[0] ?? null}>
            {(f) => <input {...f} maxLength={150} value={subject} onChange={(e) => setSubject(e.target.value.replace(/\n/g, " "))} />}
          </Field>
          {editable.map((s) => {
            const text = slots[s.slot_key] ?? "";
            const issue = checkCopy({ text, role: s.role ?? "body", locale: p.settings.base_locale, sources: sourcesOf(s), productNames: names, ...(s.max_length !== undefined ? { maxLength: s.max_length } : {}) })[0] ?? null;
            return (
              <Field key={s.slot_key} error={issue} help={{ label: `${podLabel(p, s.pod_id)} ${COPY_ROLES.find((r) => r.key === s.role)?.label ?? s.role}`, help: `원문: ${s.source_text} (${textLength(text, p.settings.base_locale)}/${s.max_length}자)` }}>
                {(f) => <textarea {...f} rows={1} value={text} onChange={(e) => setSlots((cur) => ({ ...cur, [s.slot_key]: e.target.value }))} />}
              </Field>
            );
          })}
        </>
      )}
      <Field help={{ label: "AI 수정 제안", placeholder: "예: 헤드라인을 질문형으로", help: "요청과 관련된 부분만 고친 안을 입력란에 채웁니다. 저장하지 않습니다. 텍스트 호출 1회." }}>
        {(f) => (
          <div className="input-with-button">
            <input {...f} maxLength={1000} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
            <button type="button" className="btn" disabled={!instruction.trim() || suggest.isPending} onClick={() => suggest.mutate()}>
              {suggest.isPending ? "요청 중" : "제안 받기"}
            </button>
          </div>
        )}
      </Field>
      <div className="actions">
        <button type="button" className="btn" onClick={onDone}>
          취소
        </button>
        <button type="button" className="btn btn-primary" disabled={post.isPending} onClick={() => (selected ? setConfirm(true) : void save())}>
          수정본 저장
        </button>
      </div>
      <Confirm
        open={confirm}
        title="선택된 후보를 고칠까요?"
        confirmLabel="저장"
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          void save();
        }}
      >
        <p>선택된 후보를 고치면 선택이 풀리고 다음 단계 결과가 이력으로 이동합니다.</p>
      </Confirm>
    </div>
  );
}

// ───────── 이전 라운드(F-16) ─────────

function RoundHistory({ rounds, stage, p }: { rounds: RoundView[]; stage: TextStage; p: ProjectView }) {
  const verdictLabel = useMemo(() => ({ keep: "방향 유지", revise: "수정 요청", reject: "반려" }) as Record<string, string>, []);
  return (
    <details className="history">
      <summary>이전 라운드와 피드백 보기 ({rounds.length})</summary>
      {rounds.map((r) => (
        <section key={r.id} className="history-round">
          <h3>
            {r.round}라운드 <span className="muted">{r.archived_reason ?? ""}</span>
          </h3>
          <RoundMeta r={r} />
          {r.generation_feedback && <p className="muted">재생성 의견: {r.generation_feedback}</p>}
          <ul className="plain-list">
            {r.variants
              .filter((x) => !x.replaced_at)
              .map((x) => (
                <li key={x.id}>
                  <strong>
                    {LETTER[x.position]} {x.title}
                  </strong>
                  {stage === "order" && <span className="muted"> {(x.payload.order as string[]).map((id) => podLabel(p, id)).join(" › ")}</span>}
                  {x.feedback.map((f) => (
                    <p key={f.id} className="history-fb">
                      {verdictLabel[f.verdict]} ({f.reviewer}){f.keep ? `, 유지: ${f.keep}` : ""}
                      {f.change ? `, 바꿀 점: ${f.change}` : ""}
                      {f.avoid ? `, 피할 점: ${f.avoid}` : ""}
                    </p>
                  ))}
                </li>
              ))}
          </ul>
        </section>
      ))}
    </details>
  );
}
