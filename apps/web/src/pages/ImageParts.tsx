import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { checkImagePrompt } from "@crm/domain";
import { api, ApiError, BASE } from "../api";
import { Field } from "../components/Field";
import { useToast } from "../components/Toasts";
import type { ProjectView, VariantView } from "../types";

export interface ImageDetail {
  id: string;
  variant_id: string;
  slot_key: string;
  version: number;
  status: string;
  sha256: string | null;
  prompt_text: string | null;
  scene_spec: { template?: string } | null;
  regeneration_reason: string | null;
  auto_regenerations: number;
  duration_ms: number | null;
  created_at: string;
  review: { status: string; checks: Record<string, { status: string; evidence: string }>; summary: string; model: string | null; rules_version: string; at: string } | null;
  history: { id: string; version: number; reason: string | null; created_at: string }[];
}

export function useImageDetails(p: ProjectView) {
  const gen = p.stages.find((s) => s.stage === "image")?.generation;
  const count = gen?.variants.reduce((n, v) => n + ((v as VariantView & { images?: unknown[] }).images?.length ?? 0), 0) ?? 0;
  return useQuery({
    queryKey: ["images", p.id, gen?.id, gen?.status, p.revision, count, p.job?.status, (p.job?.progress as { done?: number } | null)?.done],
    queryFn: () => api.get<{ images: ImageDetail[]; templates: Record<string, string[]> }>(`/projects/${p.id}/images`),
    enabled: !!gen,
  });
}

const STATUS_TEXT: Record<string, string> = { pass: "통과", fail: "불일치", uncertain: "확인 불가", error: "검사 못 함" };
const TEMPLATE_TEXT: Record<string, string> = {
  main_view: "메인 화면 보기",
  main_touch: "메인 화면 터치",
  cover_view: "커버 화면 보기",
  cover_selfie: "커버 화면 셀피",
  product_view: "제품 보기",
  graphic: "그래픽",
  scene: "장면",
};
const mediaSrc = (pid: string, id: string) => `${BASE}/api/projects/${pid}/media/${id}`;

function usePost(p: ProjectView) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => api.post<{ project: ProjectView }>(`/projects/${p.id}${path}`, body),
    onSuccess: (r) => {
      qc.setQueryData(["project", p.id], r.project);
      void qc.invalidateQueries({ queryKey: ["images", p.id] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "요청을 처리하지 못했습니다."),
  });
}

function slotLabel(p: ProjectView, key: string) {
  const s = p.slots.find((x) => x.slot_key === key);
  const pod = p.pods.find((x) => x.id === s?.pod_id);
  return `${pod?.label ?? key}${s && s.item_index > 0 ? ` 카드 ${s.item_index + 1}` : ""} (${s?.aspect_ratio ?? ""})`;
}

/** 프롬프트 검수 배너(F-23): 승인하면 이미지 N장과 AI 검사 N회를 요청합니다. */
export function PromptGate({ p, reviewer, checkReviewer, disabled }: { p: ProjectView; reviewer: string; checkReviewer: () => boolean; disabled: boolean }) {
  const post = usePost(p);
  const toast = useToast();
  const gen = p.stages.find((s) => s.stage === "image")!.generation!;
  const n = gen.variants.length * p.slots.filter((s) => s.kind === "image").length;
  return (
    <div className="gate-banner">
      <p>
        <strong>이미지 생성 전 프롬프트 검수</strong> · 승인하면 이미지 {n}장과 AI 검사 {n}회를 요청합니다(검사에서 불일치가 나오면 1번씩 자동 재생성).
      </p>
      {p.image_gate.length > 0 && (
        <ul className="plain-list">
          {p.image_gate.map((g) => (
            <li key={g} className="field-error-text">
              {g}
            </li>
          ))}
        </ul>
      )}
      <button
        type="button"
        className="btn btn-primary"
        disabled={disabled || post.isPending || p.image_gate.length > 0}
        onClick={() => {
          if (!checkReviewer()) return;
          post.mutate({ path: "/render-images", body: { reviewer: reviewer.trim(), expected_revision: p.revision } });
        }}
      >
        프롬프트 승인하고 이미지 만들기
      </button>
    </div>
  );
}

/** 슬롯별 프롬프트 편집(designed 상태) */
function PromptEditor({ p, v, slotKey, templates }: { p: ProjectView; v: VariantView; slotKey: string; templates: string[] }) {
  const spec = ((v.payload.slots ?? {}) as Record<string, { prompt: string; scene_spec: { template: string } }>)[slotKey];
  const [prompt, setPrompt] = useState(spec?.prompt ?? "");
  const [template, setTemplate] = useState(spec?.scene_spec?.template ?? templates[0] ?? "");
  const post = usePost(p);
  const toast = useToast();
  const dirty = prompt !== (spec?.prompt ?? "") || template !== (spec?.scene_spec?.template ?? "");
  const slot = p.slots.find((s) => s.slot_key === slotKey);
  const issue =
    checkImagePrompt({ prompt, sources: p.slots.filter((s) => s.pod_id === slot?.pod_id && s.source_text).map((s) => s.source_text!), productNames: p.products.map((x) => x.name) })[0] ?? null;
  return (
    <div className="prompt-editor">
      <p className="slot-name">{slotLabel(p, slotKey)}</p>
      <Field help={{ label: "프롬프트", help: `1~4000자. ${dirty ? "저장 안 됨." : ""}` }} error={issue}>
        {(a) => <textarea {...a} rows={3} maxLength={4000} value={prompt} onChange={(e) => setPrompt(e.target.value)} />}
      </Field>
      <div className="prompt-row">
        <label>
          <span className="muted">사용 장면 </span>
          <select value={template} onChange={(e) => setTemplate(e.target.value)}>
            {templates.map((t) => (
              <option key={t} value={t}>
                {TEMPLATE_TEXT[t] ?? t}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="btn-text" onClick={() => void navigator.clipboard?.writeText(prompt).then(() => toast.info("프롬프트를 복사했습니다."))}>
          복사
        </button>
        <button type="button" className="btn btn-small" disabled={!dirty || post.isPending} onClick={() => post.mutate({ path: "/image-prompt", body: { variant_id: v.id, slot_key: slotKey, prompt, template, expected_revision: p.revision } })}>
          저장
        </button>
      </div>
    </div>
  );
}

function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} className="lightbox" onClose={onClose} aria-label={alt}>
      <img src={src} alt={alt} />
      <form method="dialog">
        <button className="btn" autoFocus>
          닫기
        </button>
      </form>
    </dialog>
  );
}

/** 이미지 카드(F-28): 확대, 슬롯·버전·AI 상태, 근거, 검사 모델·규칙, 해시, 자동 재생성 횟수, 시간, 프롬프트 보기 */
function ImageCard({ p, img, templates, busy }: { p: ProjectView; img: ImageDetail; templates: string[]; busy: boolean }) {
  const [zoom, setZoom] = useState(false);
  const [regen, setRegen] = useState(false);
  const [reason, setReason] = useState("");
  const [template, setTemplate] = useState(img.scene_spec?.template ?? "");
  const post = usePost(p);
  const toast = useToast();
  const st = img.review?.status ?? (img.status === "done" ? "pending" : img.status);
  const src = img.sha256 ? mediaSrc(p.id, img.id) : null;
  const variant = p.stages.find((s) => s.stage === "image")?.generation?.variants.find((v) => v.id === img.variant_id);
  const design = ((variant?.payload.slots ?? {}) as Record<string, { prompt: string }>)[img.slot_key]?.prompt ?? "";
  const shown = img.prompt_text ?? design;
  return (
    <div className={`image-card status-${st}`}>
      {src ? (
        <button type="button" className="thumb" onClick={() => setZoom(true)} aria-label={`${slotLabel(p, img.slot_key)} 이미지 크게 보기`}>
          <img src={src} alt={`${slotLabel(p, img.slot_key)} 생성 이미지 버전 ${img.version}`} loading="lazy" />
        </button>
      ) : (
        <div className="thumb thumb-empty">{img.status === "stale" ? "다시 만들어야 함" : "만드는 중"}</div>
      )}
      <p className="image-meta">
        <span>{slotLabel(p, img.slot_key)}</span> <span className="num">v{img.version}</span>{" "}
        <span className={`ai-status ai-${st}`}>{img.status === "stale" ? "입력 변경됨" : (STATUS_TEXT[st] ?? "검사 대기")}</span>
      </p>
      {img.review?.summary && <p className="muted small">{img.review.summary}</p>}
      <details className="small">
        <summary>검사 근거와 기록</summary>
        <ul className="plain-list">
          {Object.entries(img.review?.checks ?? {}).map(([k, c]) => (
            <li key={k}>
              <span className={`ai-${c.status}`}>{STATUS_TEXT[c.status] ?? c.status}</span> {k.replace(/^feature:f_\w+$/, "확정 특징")}: {c.evidence}
            </li>
          ))}
        </ul>
        <p className="muted">
          검사 {img.review?.model ?? "없음"} · 규칙 {img.review?.rules_version ?? "-"} · 해시 {img.sha256?.slice(0, 16) ?? "-"} · 자동 재생성 {img.auto_regenerations}회
          {img.duration_ms ? ` · 생성 ${Math.round(img.duration_ms / 1000)}초` : ""}
        </p>
        {img.regeneration_reason && <p className="muted">재생성 사유: {img.regeneration_reason}</p>}
        {img.history.length > 0 && <p className="muted">이전 버전: {img.history.map((h) => `v${h.version}`).join(", ")}</p>}
      </details>
      <details className="small">
        <summary>프롬프트 보기 ({img.prompt_text ? "실제로 보낸 전체 문장" : "연출 프롬프트"})</summary>
        <p className="prompt-text">{shown}</p>
        <button type="button" className="btn-text" onClick={() => void navigator.clipboard?.writeText(shown).then(() => toast.info("프롬프트를 복사했습니다."))}>
          복사
        </button>
      </details>
      {img.sha256 && (
        <div className="image-actions">
          <button type="button" className="btn-text" disabled={busy || post.isPending} onClick={() => post.mutate({ path: "/check-image", body: { image_id: img.id, expected_revision: p.revision } })}>
            AI 재검사
          </button>
          <button type="button" className="btn-text" disabled={busy} onClick={() => setRegen((x) => !x)}>
            이 이미지만 재생성
          </button>
        </div>
      )}
      {regen && (
        <div className="regen-box">
          <Field help={{ label: "재생성 사유", placeholder: "예: 손가락 모양이 어색함", help: "필수, 2000자 이하. 이미지 선택이 풀리고 최종 승인이 취소됩니다." }} required>
            {(a) => <textarea {...a} rows={2} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />}
          </Field>
          <label className="small">
            <span className="muted">사용 장면 </span>
            <select value={template} onChange={(e) => setTemplate(e.target.value)}>
              {templates.map((t) => (
                <option key={t} value={t}>
                  {TEMPLATE_TEXT[t] ?? t}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-small btn-primary"
            disabled={!reason.trim() || post.isPending}
            onClick={() => post.mutate({ path: "/regenerate-image", body: { image_id: img.id, reason, template, expected_revision: p.revision } }, { onSuccess: () => setRegen(false) })}
          >
            다시 만들기
          </button>
        </div>
      )}
      {zoom && src && <Lightbox src={src} alt={`${slotLabel(p, img.slot_key)} 생성 이미지`} onClose={() => setZoom(false)} />}
    </div>
  );
}

/** 후보 한 개의 이미지 영역: designed면 프롬프트 편집, 아니면 이미지 카드 */
export function ImageCandidateContent({ p, v, details, busy }: { p: ProjectView; v: VariantView; details?: { images: ImageDetail[]; templates: Record<string, string[]> }; busy: boolean }) {
  const gen = p.stages.find((s) => s.stage === "image")!.generation!;
  const keys = p.slots.filter((s) => s.kind === "image").map((s) => s.slot_key);
  if (gen.status === "designed") {
    return (
      <div className="image-slots">
        {keys.map((k) => (
          <PromptEditor key={`${v.id}-${k}`} p={p} v={v} slotKey={k} templates={details?.templates[k] ?? []} />
        ))}
      </div>
    );
  }
  return (
    <div className="image-slots">
      {keys.map((k) => {
        const img = details?.images.find((i) => i.variant_id === v.id && i.slot_key === k);
        return img ? (
          <ImageCard key={img.id} p={p} img={img} templates={details?.templates[k] ?? []} busy={busy} />
        ) : (
          <div key={k} className="image-card">
            <div className="thumb thumb-empty">아직 없음</div>
            <p className="image-meta">{slotLabel(p, k)}</p>
          </div>
        );
      })}
    </div>
  );
}

/** 입력이 바뀌어 다시 만들어야 하는 이미지(제품 특징·레퍼런스 변경 뒤) */
export function StaleBanner({ p, details, disabled }: { p: ProjectView; details?: { images: ImageDetail[] }; disabled: boolean }) {
  const post = usePost(p);
  const stale = details?.images.filter((i) => i.status === "stale").length ?? 0;
  if (!stale) return null;
  return (
    <div className="notice notice-caution">
      <p>제품 특징이나 레퍼런스가 바뀌어 다시 만들어야 하는 이미지가 {stale}장 있습니다.</p>
      <button type="button" className="btn btn-small" disabled={disabled || post.isPending || p.image_gate.length > 0} onClick={() => post.mutate({ path: "/rerender-stale", body: {} })}>
        바뀐 이미지만 다시 만들기
      </button>
    </div>
  );
}

/** 생성 중 실시간 갤러리 개수(F-40) */
export function galleryCount(p: ProjectView): { done: number; total: number } | null {
  const pr = p.job?.progress as { done?: number; total?: number } | null;
  if (!p.job || p.job.stage !== "image" || !pr?.total) return null;
  return { done: pr.done ?? 0, total: pr.total };
}
