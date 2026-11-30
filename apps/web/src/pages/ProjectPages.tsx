import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useStepShortcuts } from "../shortcuts";
import { Link, Navigate, useParams } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ACTIVE_JOB, useProject } from "../hooks";
import { PERSONA_PRESETS, PRODUCT_CATEGORIES, canonicalJson, type PodTemplate } from "@crm/domain";
import { api, ApiError } from "../api";
import { Confirm } from "../components/Confirm";
import { BriefForm, EstimatePanel, LocaleForm, ScoringForm, type BriefDraft, type LocaleDraft, type ScoringDraft } from "../components/Forms";
import { PodEditor } from "../components/PodEditor";
import { GenerateStage } from "./GenerateStage";
import { FeaturesStage } from "./FeaturesStage";
import { AssemblyStage } from "./AssemblyStage";
import { FinalStage } from "./FinalStage";
import { TranslationStage } from "./TranslationStage";
import { ErrorLog, PromptExportButton } from "../components/ErrorLog";
import { StageGuide } from "../components/StageGuide";
import { RubricPanel } from "../components/Scoring";
import { StageRail } from "../components/StageRail";
import { useToast } from "../components/Toasts";
import { useDirty } from "../dirty";
import { buildSteps, startStep, type StepKey } from "../steps";
import { local } from "../store";
import type { ProjectView } from "../types";

/** 프로젝트를 바꾸는 요청. 응답의 프로젝트 뷰로 캐시를 바로 갱신합니다. */
function useProjectMutation(id: string, path: string, success: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (body: unknown) => api.post<{ project: ProjectView }>(`/projects/${id}${path}`, body),
    onSuccess: (r) => {
      qc.setQueryData(["project", id], r.project);
      void qc.invalidateQueries({ queryKey: ["projects"] });
      toast.info(success);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "저장하지 못했습니다."),
  });
}

const hasResults = (p: ProjectView) => p.stages.some((s) => s.generation && !s.selection?.auto);

/** /p/$id: 진행 상태로 시작 화면을 정합니다(F-05). */
export function ProjectIndex() {
  const { id } = useParams({ strict: false }) as { id: string };
  const q = useProject(id);
  if (q.isError) return <ProjectError error={q.error} />;
  if (!q.data) return <p role="status">불러오는 중입니다.</p>;
  return <Navigate to="/p/$id/$step" params={{ id, step: startStep(q.data) }} replace />;
}

function ProjectError({ error }: { error: unknown }) {
  useEffect(() => {
    if (error instanceof ApiError && error.status === 404) local.setLastProject(null);
  }, [error]);
  return (
    <main className="page-single">
      <p className="notice notice-error">{error instanceof Error ? error.message : "프로젝트를 불러오지 못했습니다."}</p>
      <p>
        <Link to="/projects">프로젝트 기록으로 돌아가기</Link>
      </p>
    </main>
  );
}

export function ProjectStepPage() {
  const { id, step } = useParams({ strict: false }) as { id: string; step: StepKey };
  const q = useProject(id);
  useEffect(() => {
    if (q.data) local.setLastProject(q.data.id);
  }, [q.data]);
  const steps = q.data ? buildSteps(q.data) : null;
  useStepShortcuts(id, steps, step);
  if (q.isError) return <ProjectError error={q.error} />;
  if (!q.data || !steps) return <p role="status">불러오는 중입니다.</p>;
  const p = q.data;
  const current = steps.find((s) => s.key === step);
  if (!current) return <Navigate to="/p/$id/$step" params={{ id, step: startStep(p) }} replace />;
  return (
    <div className="project-layout">
      <StageRail projectId={p.id} steps={steps} current={current.key} />
      <main className="project-main" aria-labelledby="step-title">
        {step !== "order" && step !== "copy" && step !== "image" && <JobBanner p={p} />}
        {step === "setup" && <SetupStep p={p} />}
        {step === "pods" && <PodsStep p={p} />}
        {(step === "order" || step === "copy" || step === "image") && <GenerateStage key={step} p={p} stage={step} />}
        {step === "features" && <FeaturesStage p={p} />}
        {step === "assembly" && <AssemblyStage p={p} />}
        {step === "final" && <FinalStage p={p} />}
        {step === "translation" && <TranslationStage p={p} />}
        {!["setup", "pods", "features", "order", "copy", "image", "assembly", "final", "translation"].includes(step) && <LaterStep p={p} title={current.label} note={current.note} step={step} />}
        {step === "image" && p.stages.find((s) => s.stage === "image")?.generation && (
          <div className="actions">
            <PromptExportButton p={p} />
          </div>
        )}
        <ErrorLog p={p} />
      </main>
    </div>
  );
}

function JobBanner({ p }: { p: ProjectView }) {
  if (!p.job) return null;
  if (ACTIVE_JOB.includes(p.job.status))
    return (
      <p className="notice notice-progress" role="status">
        {p.job.message ?? "작업 중입니다."}
      </p>
    );
  if (p.job.status === "failed" || p.job.status === "waiting_retry")
    return <p className="notice notice-error">{p.job.error ?? p.job.message ?? "마지막 작업이 끝나지 않았습니다."}</p>;
  return null;
}

function StepHead({ title, received, children }: { title: string; received: string; children?: ReactNode }) {
  return (
    <div className="step-head">
      <h1 id="step-title">{title}</h1>
      <p className="received">전달받은 데이터: {received}</p>
      {children}
    </div>
  );
}

const receivedSummary = (p: ProjectView) =>
  `제품 ${p.products.length}개, POD ${p.pods.length}개, 베이스 언어 ${p.settings.base_locale}${p.settings.target_locales.length ? `, 대상 언어 ${p.settings.target_locales.join(", ")}` : ""}`;

// ───────────── 설정·자료 ─────────────

function SetupStep({ p }: { p: ProjectView }) {
  const [locales, setLocales] = useState<LocaleDraft>({ source_locale: p.settings.source_locale, base_locale: p.settings.base_locale, target_locales: p.settings.target_locales });
  const [scoring, setScoring] = useState<ScoringDraft>({ enabled: p.settings.scoring.enabled, threshold: p.settings.scoring.threshold });
  const [ragMode, setRagMode] = useState(p.settings.rag_mode);
  const [brief, setBrief] = useState<BriefDraft>(p.brief as BriefDraft);
  const [confirm, setConfirm] = useState<null | { title: string; body: string; run: () => void }>(null);
  const { setDirty } = useDirty();
  const settingsM = useProjectMutation(p.id, "/settings", "설정을 저장했습니다.");
  const briefM = useProjectMutation(p.id, "/brief", "페르소나를 저장했습니다.");

  const settingsDirty = canonicalJson(locales) !== canonicalJson({ source_locale: p.settings.source_locale, base_locale: p.settings.base_locale, target_locales: p.settings.target_locales }) || canonicalJson(scoring) !== canonicalJson({ enabled: p.settings.scoring.enabled, threshold: p.settings.scoring.threshold }) || ragMode !== p.settings.rag_mode;
  const briefDirty = canonicalJson(brief) !== canonicalJson(p.brief);
  useEffect(() => {
    setDirty(settingsDirty || briefDirty);
    return () => setDirty(false);
  }, [settingsDirty, briefDirty, setDirty]);

  const saveSettings = () => {
    const run = () => settingsM.mutate({ ...locales, scoring, rag_mode: ragMode, expected_revision: p.revision });
    const baseChanged = locales.source_locale !== p.settings.source_locale || locales.base_locale !== p.settings.base_locale;
    if (baseChanged && hasResults(p))
      return setConfirm({ title: "언어를 바꿀까요?", body: "원문 또는 베이스 언어를 바꾸면 모든 생성 단계의 결과와 선택이 이력으로 이동하고 최종 승인이 취소됩니다.", run });
    run();
  };
  const saveBrief = () => {
    const run = () => briefM.mutate({ brief, expected_revision: p.revision });
    if (hasResults(p)) return setConfirm({ title: "페르소나를 바꿀까요?", body: "페르소나나 소구 강도를 바꾸면 모든 생성 단계의 결과와 선택이 이력으로 이동하고 최종 승인이 취소됩니다.", run });
    run();
  };

  return (
    <>
      <StepHead title="설정·자료" received={receivedSummary(p)} />
      <StageGuide
        stage="setup"
        human="메일을 받을 페르소나와 진행 언어를 정합니다. 채점은 필요할 때만 켭니다."
        ai="이 단계에서는 AI를 호출하지 않습니다."
        note="페르소나·언어를 바꾸면 이미 만든 후보는 이력으로 이동합니다."
      />
      <section className="section" aria-labelledby="sec-brief">
        <h2 id="sec-brief">브리프</h2>
        <BriefForm value={brief} onChange={setBrief} />
        <div className="actions">
          <button type="button" className="btn btn-primary" disabled={!briefDirty || briefM.isPending} onClick={saveBrief}>
            페르소나 저장
          </button>
        </div>
      </section>
      <section className="section" aria-labelledby="sec-lang">
        <h2 id="sec-lang">언어</h2>
        <LocaleForm value={locales} onChange={setLocales} />
        <h2 id="sec-score">채점</h2>
        <ScoringForm value={scoring} onChange={setScoring} />
        {scoring.enabled && <RubricPanel selected={p.settings.scoring.rubric_id} onSelect={(id) => settingsM.mutate({ scoring: { rubric_id: id } })} />}
        <p className="section-note">채점 기준은 계정에 저장되어 프로젝트끼리 함께 씁니다.</p>
        <h2 id="sec-rag">과거 승인 검색</h2>
        <label className="inline-select">
          <span className="muted">과거 승인 예시</span>
          <select value={ragMode} onChange={(e) => setRagMode(e.target.value)}>
            <option value="off">끄기</option>
            <option value="on">모든 후보에 넣기</option>
            <option value="ab">일부 후보에만 넣어 비교(A/B)</option>
          </select>
        </label>
        <p className="section-note">
          내 다른 프로젝트에서 고른 후보와 반려·수정 의견을 같은 언어끼리 찾아 생성 프롬프트에 참고로 붙입니다. 생성할 때 임베딩 호출이 추가되고(새 문서 64개당 1번 + 검색 1번), 과거 기록이 없으면 건너뜁니다. A/B 결과는 리포트에서 봅니다.
        </p>
        <div className="actions">
          <button type="button" className="btn btn-primary" disabled={!settingsDirty || settingsM.isPending} onClick={saveSettings}>
            설정 저장
          </button>
        </div>
      </section>
      <section className="section" aria-labelledby="sec-products">
        <h2 id="sec-products">제품</h2>
        <ul className="plain-list">
          {p.products.map((pr) => (
            <li key={pr.id}>
              {pr.name} <span className="muted">{PRODUCT_CATEGORIES.find((c) => c.key === pr.category)?.label}</span>
            </li>
          ))}
          {p.products.length === 0 && <li className="muted">연결된 제품이 없습니다.</li>}
        </ul>
        <p className="section-note">제품을 추가하거나 빼려면 새 프로젝트를 만드세요.</p>
        <h2 id="sec-sources">자료 출처</h2>
        <ul className="plain-list">
          {p.sources.map((s, i) => (
            <li key={i}>
              {{ manual: "직접 입력", preset: "예제로 시작", url: "URL 수집", capture: "캡처 추출" }[s.kind] ?? s.kind}
              {s.url ? ` (${s.url})` : ""} <span className="muted">{new Date(s.at).toLocaleString("ko-KR")}</span>
            </li>
          ))}
        </ul>
      </section>
      <Confirm
        open={!!confirm}
        title={confirm?.title ?? ""}
        confirmLabel="바꾸고 저장"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          confirm?.run();
          setConfirm(null);
        }}
      >
        <p>{confirm?.body}</p>
      </Confirm>
    </>
  );
}

// ───────────── POD 구조 ─────────────

function PodsStep({ p }: { p: ProjectView }) {
  const [pods, setPods] = useState<PodTemplate[]>(p.pods);
  const [confirm, setConfirm] = useState(false);
  const { setDirty } = useDirty();
  const m = useProjectMutation(p.id, "/pods", "POD 구조를 저장했습니다.");
  useEffect(() => setPods(p.pods), [p.pod_version]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = useMemo(() => canonicalJson(pods) !== canonicalJson(p.pods), [pods, p.pods]);
  useEffect(() => {
    setDirty(dirty);
    return () => setDirty(false);
  }, [dirty, setDirty]);
  const persona = PERSONA_PRESETS.find((x) => x.key === p.brief.persona);
  const save = () => m.mutate({ pods, expected_revision: p.revision });

  return (
    <>
      <StepHead title="POD 구조" received={receivedSummary(p)} />
      <StageGuide
        stage="pods"
        human="메일을 이루는 POD와 각 POD의 이미지·카피 슬롯, 원문을 확인하고 고칩니다. 위치를 고정할 POD를 정합니다."
        ai="이 단계에서는 AI를 호출하지 않습니다. 순서·카피·이미지 연출은 다음 단계에서 AI가 후보로 만듭니다."
        note={persona ? `${persona.label} 페르소나의 순서 힌트: ${persona.orderHint.note}` : undefined}
      />
      <EstimatePanel estimate={p.estimate} />
      <PodEditor pods={pods} products={p.products} onChange={setPods} />
      <div className="actions actions-sticky">
        {dirty && <span className="muted">저장하지 않은 변경이 있습니다.</span>}
        <button type="button" className="btn" disabled={!dirty} onClick={() => setPods(p.pods)}>
          되돌리기
        </button>
        <button type="button" className="btn btn-primary" disabled={!dirty || m.isPending} onClick={() => (hasResults(p) ? setConfirm(true) : save())}>
          POD 구조 저장
        </button>
      </div>
      <Confirm
        open={confirm}
        title="POD 구조를 바꿀까요?"
        confirmLabel="바꾸고 저장"
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          save();
          setConfirm(false);
        }}
      >
        <p>POD 구조를 바꾸면 모든 생성 단계의 결과와 선택이 이력으로 이동하고 최종 승인이 취소됩니다.</p>
      </Confirm>
    </>
  );
}

// ───────────── 아직 만들지 않은 단계 ─────────────

const LATER: Record<string, string> = {
};

function LaterStep({ p, title, note, step }: { p: ProjectView; title: string; note?: string; step: StepKey }) {
  const stage = p.stages.find((s) => s.stage === step);
  return (
    <>
      <StepHead title={title} received={receivedSummary(p)} />
      {note && <p className="notice notice-caution">{note}</p>}
      {stage?.selection && (
        <p className="section-note">
          선택됨: {stage.selection.auto ? "시스템 자동 선택" : `${stage.selection.reviewer}, ${stage.selection.note}`}
        </p>
      )}
      <p className="empty">{LATER[step]}</p>
    </>
  );
}
