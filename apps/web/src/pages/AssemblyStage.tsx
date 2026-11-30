import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { COPY_ROLES, LAYOUTS } from "@crm/domain";
import { api, ApiError } from "../api";
import { Field } from "../components/Field";
import { StageGuide } from "../components/StageGuide";
import { useToast } from "../components/Toasts";
import { local } from "../store";
import { ScoreBox, useScoreAction, useScores } from "../components/Scoring";
import type { ProjectView } from "../types";

interface SlotV {
  slot_key: string;
  kind: "copy" | "image";
  role: string | null;
  item_index: number;
  source_text: string | null;
  text: string;
  original_text: string | null;
  edited: boolean;
  policy_issues: string[];
  image_id: string | null;
  upload_sha: string | null;
  original_image_id: string | null;
  crop: { x: number; y: number; w: number; h: number } | null;
  width_pct: number;
  copy_candidates: { variant_id: string; title: string; text: string }[];
  image_candidates: { variant_id: string; title: string; image_id: string }[];
}
interface Layer {
  id: string;
  kind: "text" | "image";
  slot_key: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  style?: { font_size?: number; color?: string; weight?: number; align?: "left" | "center" | "right" };
}
interface PodV {
  pod_id: string;
  label: string;
  locked: boolean;
  position: number;
  mode: "grid" | "free";
  layout: string;
  overlay: { v: string; h: string; scrim?: boolean; mobile_stack?: boolean; text_color?: string } | null;
  free_layers: { height: number; background: string; layers: Layer[] } | null;
  alt_text: string;
  link: string;
  readability: { kind: string; warnings: { type: string; message: string; target: string }[]; at: string }[];
  slots: SlotV[];
}
interface AssemblyV {
  id: string;
  subject: { text: string; original: string; edited: boolean; policy_issues: string[] };
  subject_candidates: { variant_id: string; title: string; text: string }[];
  pods: PodV[];
  policy_blocking: string[];
  free_render_stale: string[];
  image_heavy: { message: string } | null;
  image_gate: string[];
  edits: { id: string; target: string; field: string; before: unknown; after: unknown; reviewer: string | null; at: string }[];
}
interface Preview {
  subject: string;
  css: string;
  pods: Record<string, string>;
  order: string[];
  html: string;
}

const roleLabel = (r: string | null) => COPY_ROLES.find((x) => x.key === r)?.label ?? (r === "product" ? "제품 이미지" : r === "scene" ? "장면 이미지" : r === "graphic" ? "그래픽" : (r ?? ""));

function useAssembly(p: ProjectView, locale: string) {
  const a = useQuery({ queryKey: ["assembly", p.id, p.revision], queryFn: () => api.get<{ assembly: AssemblyV | null }>(`/projects/${p.id}/assembly`).then((r) => r.assembly) });
  const pv = useQuery({ queryKey: ["assembly-preview", p.id, p.revision, locale], queryFn: () => api.get<Preview>(`/projects/${p.id}/assembly/preview?locale=${encodeURIComponent(locale)}`), enabled: !!a.data });
  return { a, pv };
}

function useEdit(p: ProjectView) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (ops: unknown[]) => api.post<{ project: ProjectView; assembly: AssemblyV }>(`/projects/${p.id}/assembly`, { ops, reviewer: local.reviewer() || undefined }),
    onSuccess: (r) => {
      qc.setQueryData(["project", p.id], r.project);
      qc.setQueryData(["assembly", p.id, r.project.revision], r.assembly);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "저장하지 못했습니다."),
  });
}

/** 미리보기는 iframe 없이 페이지 안 DOM에 그리고 Shadow DOM으로 스타일을 격리합니다(R-09). */
function ShadowHtml({ css, html, mobile, scale }: { css: string; html: string; mobile: boolean; scale: number }) {
  const host = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const root = el.shadowRoot ?? el.attachShadow({ mode: "open" });
    const w = mobile ? 375 : 600;
    root.innerHTML = `<style>${css}:host{all:initial;display:block}.frame{width:${w}px;overflow:hidden;background:#f2f3f5}</style><div class="frame ${mobile ? "m375" : ""}">${html}</div>`;
    const frame = root.querySelector(".frame") as HTMLElement;
    const ro = new ResizeObserver(() => setHeight(frame.offsetHeight));
    ro.observe(frame);
    setHeight(frame.offsetHeight);
    return () => ro.disconnect();
  }, [css, html, mobile]);
  const w = mobile ? 375 : 600;
  // 축소한 크기에 감싸는 영역 높이를 직접 맞춥니다(R-10 축소 뷰포트)
  return (
    <div className="scaled" style={{ width: w * scale, height: height * scale }}>
      <div ref={host} style={{ width: w, transform: `scale(${scale})`, transformOrigin: "top left" }} />
    </div>
  );
}

function useFitScale(max: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setScale(Math.min(1, el.clientWidth / max)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [max]);
  return { ref, scale };
}

export function AssemblyStage({ p }: { p: ProjectView }) {
  const [locale, setLocale] = useState(p.settings.base_locale);
  const { a, pv } = useAssembly(p, locale);
  const edit = useEdit(p);
  const toast = useToast();
  const qc = useQueryClient();
  const [width, setWidth] = useState<600 | 375>(600);
  const render = useMutation({
    mutationFn: () => api.post<{ rendered: number }>(`/projects/${p.id}/assembly/render-free`),
    onSuccess: (r) => {
      toast.info(r.rendered ? `자유 배치 POD ${r.rendered}개를 렌더링했습니다.` : "이미 최신입니다.");
      void qc.invalidateQueries({ queryKey: ["assembly", p.id] });
      void qc.invalidateQueries({ queryKey: ["assembly-preview", p.id] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "렌더링하지 못했습니다."),
  });
  const fit = useFitScale(600 + 375 + 32);
  if (a.isPending) return <p role="status">불러오는 중입니다.</p>;
  if (!a.data)
    return (
      <>
        <div className="step-head">
          <h1 id="step-title">조립</h1>
        </div>
        <p className="empty">이미지 단계에서 후보를 고르면 선택된 순서·카피·이미지로 조립본이 만들어집니다.</p>
      </>
    );
  const asm = a.data;
  const preview = pv.data;
  const ordered = [...asm.pods].sort((x, y) => x.position - y.position);
  const move = (i: number, d: -1 | 1) => {
    const ids = ordered.map((x) => x.pod_id);
    let j = i + d;
    while (j >= 0 && j < ids.length && ordered[j]!.locked) j += d;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    edit.mutate([{ op: "order", order: ids }]);
  };

  return (
    <>
      <div className="step-head">
        <h1 id="step-title">조립</h1>
        <p className="received">전달받은 데이터: 선택된 순서·카피·이미지(수정해도 앞 단계는 그대로입니다)</p>
      </div>
      <StageGuide
        stage="assembly"
        human="POD마다 카피·이미지·배치를 직접 고칩니다. 앞 단계로 돌아가지 않아도 됩니다. 고친 내용은 원래 선택과의 차이로 기록됩니다."
        ai="AI 수정 제안, 대체 텍스트 초안, 가독성 의미 검사는 버튼을 누를 때만 합니다. 겹침·명암비·글씨 크기 계산은 AI 없이 바로 합니다."
        note="조립을 고치면 최종 승인이 취소됩니다. 카피 정책 위반이 남아 있으면 최종 승인을 할 수 없습니다."
      />

      <section className="assembly-top">
        <SubjectEditor asm={asm} onSave={(ops) => edit.mutate(ops)} busy={edit.isPending} />
        <div className="assembly-tools">
          <span className="muted">전체 배치</span>
          {(["text_first", "image_first", "alternate"] as const).map((k) => (
            <button key={k} type="button" className="btn btn-small" disabled={edit.isPending} onClick={() => edit.mutate([{ op: "layout_preset", preset: k }])}>
              {{ text_first: "텍스트 먼저", image_first: "이미지 먼저", alternate: "좌우 교차" }[k]}
            </button>
          ))}
          <label className="inline-select">
            <span className="muted">모든 POD에 적용</span>
            <select value="" onChange={(e) => e.target.value && edit.mutate([{ op: "layout_all", layout: e.target.value }])}>
              <option value="">배치 고르기</option>
              {LAYOUTS.map((l) => (
                <option key={l.key} value={l.key}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {p.settings.scoring.enabled && <AssemblyScore p={p} />}
        {asm.policy_blocking.length > 0 && <p className="notice notice-error">카피 정책 위반 {asm.policy_blocking.length}곳이 남아 있어 최종 승인을 할 수 없습니다.</p>}
        {asm.image_heavy && <p className="notice notice-caution">{asm.image_heavy.message}</p>}
        {asm.free_render_stale.length > 0 && (
          <div className="notice notice-caution">
            <p>자유 배치 POD {asm.free_render_stale.length}개를 다시 렌더링해야 메일에 반영됩니다.</p>
            <button type="button" className="btn btn-small" disabled={render.isPending} onClick={() => render.mutate()}>
              {render.isPending ? "렌더링 중" : "자유 배치 렌더링"}
            </button>
          </div>
        )}
      </section>

      {preview && (
        <details className="full-preview" open>
          <summary>전체 미리보기 (600px · 375px)</summary>
          {p.settings.target_locales.length > 0 && (
            <label className="inline-select">
              <span className="muted">언어</span>
              <select value={locale} onChange={(e) => setLocale(e.target.value)}>
                {[p.settings.base_locale, ...p.settings.target_locales].map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
          )}
          {preview && <p className="small">메일 제목: {preview.subject}</p>}
          <div className="preview-pair" ref={fit.ref}>
            <figure>
              <figcaption>600px</figcaption>
              <ShadowHtml css={preview.css} html={ordered.map((x) => preview.pods[x.pod_id] ?? "").join("")} mobile={false} scale={fit.scale * 0.62} />
            </figure>
            <figure>
              <figcaption>375px</figcaption>
              <ShadowHtml css={preview.css} html={ordered.map((x) => preview.pods[x.pod_id] ?? "").join("")} mobile scale={fit.scale * 0.62} />
            </figure>
          </div>
        </details>
      )}

      <div className="width-toggle" role="group" aria-label="POD 미리보기 폭">
        {([600, 375] as const).map((w) => (
          <button key={w} type="button" className={`tab${width === w ? " tab-active" : ""}`} aria-pressed={width === w} onClick={() => setWidth(w)}>
            {w}px
          </button>
        ))}
      </div>

      <ol className="pod-rows">
        {ordered.map((pod, i) => (
          <li key={pod.pod_id} className="pod-row">
            <div className="pod-row-preview">
              {preview?.pods[pod.pod_id] ? <ShadowHtml css={preview.css} html={preview.pods[pod.pod_id]!} mobile={width === 375} scale={0.75} /> : <p className="muted">미리보기를 불러오는 중입니다.</p>}
            </div>
            <PodPanel p={p} pod={pod} index={i} total={ordered.length} onMove={move} edit={edit} />
          </li>
        ))}
      </ol>

      <EditHistory asm={asm} busy={edit.isPending} onRevert={(ops) => edit.mutate(ops)} />
    </>
  );
}

function AssemblyScore({ p }: { p: ProjectView }) {
  const scores = useScores(p);
  const act = useScoreAction(p);
  const locales = [p.settings.base_locale, ...p.settings.target_locales];
  if (!scores.data?.rubric) return <p className="muted small">채점 기준을 설정에서 고르면 조립본을 채점할 수 있습니다.</p>;
  return (
    <div className="assembly-scores">
      {locales.map((l) => (
        <div key={l}>
          <p className="small muted">조립본 점수 ({l})</p>
          <ScoreBox score={scores.data!.scores.find((s) => s.target_kind === "assembly" && s.locale === l)} onScore={() => act.mutate({ kind: "assembly", locale: l })} busy={act.isPending} />
        </div>
      ))}
    </div>
  );
}

function SubjectEditor({ asm, onSave, busy }: { asm: AssemblyV; onSave: (ops: unknown[]) => void; busy: boolean }) {
  const [text, setText] = useState(asm.subject.text);
  useEffect(() => setText(asm.subject.text), [asm.subject.text]);
  return (
    <div className="subject-editor">
      <Field help={{ label: "메일 제목", help: `150자 이하, 한 줄.${asm.subject.edited ? ` 원래 선택: ${asm.subject.original}` : ""}` }} error={asm.subject.policy_issues[0] ?? null}>
        {(f) => <input {...f} maxLength={150} value={text} onChange={(e) => setText(e.target.value.replace(/\n/g, " "))} onBlur={() => text !== asm.subject.text && onSave([{ op: "copy", slot_key: "$subject", text }])} />}
      </Field>
      <label className="inline-select">
        <span className="muted">다른 후보 제목으로</span>
        <select value="" disabled={busy} onChange={(e) => e.target.value && onSave([{ op: "copy_from", slot_key: "$subject", variant_id: e.target.value }])}>
          <option value="">고르기</option>
          {asm.subject_candidates.map((c) => (
            <option key={c.variant_id} value={c.variant_id}>
              {c.title}: {c.text}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

function PodPanel({ p, pod, index, total, onMove, edit }: { p: ProjectView; pod: PodV; index: number; total: number; onMove: (i: number, d: -1 | 1) => void; edit: ReturnType<typeof useEdit> }) {
  const toast = useToast();
  const qc = useQueryClient();
  const send = (ops: unknown[]) => edit.mutate(ops);
  const hasImage = pod.slots.some((s) => s.kind === "image");
  const ov = pod.overlay ?? { v: "middle", h: "left", scrim: true, mobile_stack: true, text_color: "light" };
  const check = useMutation({
    mutationFn: () => api.post<{ warnings: unknown[] }>(`/projects/${p.id}/assembly/check`, { pod_id: pod.pod_id }),
    onSuccess: (r) => {
      toast.info(r.warnings.length ? `AI 검사에서 ${r.warnings.length}건을 찾았습니다.` : "AI 검사에서 문제를 찾지 못했습니다.");
      void qc.invalidateQueries({ queryKey: ["assembly", p.id] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "AI 검사를 하지 못했습니다."),
  });
  const warnings = pod.readability.flatMap((r) => r.warnings.map((w) => ({ ...w, kind: r.kind })));
  return (
    <div className="pod-panel">
      <div className="pod-panel-head">
        <h3>
          <span className="pod-pos">{index + 1}</span>
          {pod.label}
          {pod.locked && <span className="muted"> (위치 고정)</span>}
        </h3>
        {!pod.locked && (
          <span className="order-tools">
            <button type="button" className="btn-text" disabled={index === 0} onClick={() => onMove(index, -1)}>
              위로
            </button>
            <button type="button" className="btn-text" disabled={index === total - 1} onClick={() => onMove(index, 1)}>
              아래로
            </button>
          </span>
        )}
      </div>
      <div className="panel-row">
        <label className="inline-select">
          <span className="muted">방식</span>
          <select value={pod.mode} onChange={(e) => send([{ op: "layout", pod_id: pod.pod_id, mode: e.target.value }])}>
            <option value="grid">칸 맞춤(글자는 텍스트로 유지)</option>
            <option value="free">자유 배치(이미지 1장으로)</option>
          </select>
        </label>
        {pod.mode === "grid" && (
          <label className="inline-select">
            <span className="muted">배치</span>
            <select value={pod.layout} onChange={(e) => send([{ op: "layout", pod_id: pod.pod_id, layout: e.target.value }])}>
              {LAYOUTS.filter((l) => hasImage || l.key !== "overlay").map((l) => (
                <option key={l.key} value={l.key}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {pod.mode === "grid" && pod.layout === "overlay" && (
        <fieldset className="overlay-box">
          <legend>오버레이 위치</legend>
          <div className="overlay-grid" role="radiogroup" aria-label="카피 위치">
            {(["top", "middle", "bottom"] as const).flatMap((v) =>
              (["left", "center", "right"] as const).map((h) => (
                <button
                  key={`${v}-${h}`}
                  type="button"
                  role="radio"
                  aria-checked={ov.v === v && ov.h === h}
                  aria-label={`${{ top: "위", middle: "가운데", bottom: "아래" }[v]} ${{ left: "왼쪽", center: "가운데", right: "오른쪽" }[h]}`}
                  className={`ov-cell${ov.v === v && ov.h === h ? " on" : ""}`}
                  onClick={() => send([{ op: "layout", pod_id: pod.pod_id, overlay: { ...ov, v, h } }])}
                />
              )),
            )}
          </div>
          <label className="choice">
            <input type="checkbox" checked={!!ov.scrim} onChange={(e) => send([{ op: "layout", pod_id: pod.pod_id, overlay: { ...ov, scrim: e.target.checked } }])} />
            <span>글자 뒤에 반투명 배경 깔기</span>
          </label>
          <label className="choice">
            <input type="checkbox" checked={!!ov.mobile_stack} onChange={(e) => send([{ op: "layout", pod_id: pod.pod_id, overlay: { ...ov, mobile_stack: e.target.checked } }])} />
            <span>모바일에서는 이미지 아래로 내리기</span>
          </label>
          <label className="inline-select">
            <span className="muted">글자 색</span>
            <select value={ov.text_color ?? "light"} onChange={(e) => send([{ op: "layout", pod_id: pod.pod_id, overlay: { ...ov, text_color: e.target.value } }])}>
              <option value="light">밝게(흰색)</option>
              <option value="dark">어둡게</option>
            </select>
          </label>
        </fieldset>
      )}

      {pod.slots.map((s) => (s.kind === "copy" ? <CopySlotEditor key={s.slot_key} p={p} s={s} send={send} /> : <ImageSlotEditor key={s.slot_key} p={p} s={s} send={send} />))}

      {pod.mode === "free" && <FreeEditor p={p} pod={pod} send={send} />}

      <Field help={{ label: "링크", placeholder: "예: https://www.samsung.com/sec/event/...", help: "http·https·mailto. 버튼과 이미지에 걸립니다. 자유 배치 POD는 이미지 전체에 1개입니다." }}>
        {(f) => <input {...f} defaultValue={pod.link} onBlur={(e) => e.target.value !== pod.link && send([{ op: "link", pod_id: pod.pod_id, url: e.target.value }])} />}
      </Field>

      {(pod.mode === "free" || pod.layout === "overlay") && (
        <div className="readability">
          <p className="small">
            <strong>겹침·가독성</strong>{" "}
            <button type="button" className="btn-text" disabled={check.isPending} onClick={() => check.mutate()}>
              {check.isPending ? "검사 중" : "AI 검사"}
            </button>
          </p>
          {warnings.length === 0 ? (
            <p className="muted small">계산 검사에서 문제를 찾지 못했습니다.</p>
          ) : (
            <ul className="plain-list">
              {warnings.map((w, k) => (
                <li key={k} className="small warn-line">
                  ⚠ {w.message} <span className="muted">({w.kind === "ai" ? "AI" : "계산"})</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function CopySlotEditor({ p, s, send }: { p: ProjectView; s: SlotV; send: (ops: unknown[]) => void }) {
  const [text, setText] = useState(s.text);
  const [instruction, setInstruction] = useState("");
  const toast = useToast();
  useEffect(() => setText(s.text), [s.text]);
  const suggest = useMutation({
    mutationFn: () => api.post<{ text: string }>(`/projects/${p.id}/assembly/suggest`, { slot_key: s.slot_key, instruction }),
    onSuccess: (r) => {
      setText(r.text);
      toast.info("AI 제안을 입력란에 채웠습니다. 확인한 뒤 저장을 누르세요.");
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "AI 제안을 받지 못했습니다."),
  });
  const dirty = text !== s.text;
  return (
    <div className={`slot-edit${s.edited ? " is-edited" : ""}`}>
      <Field
        help={{ label: `${roleLabel(s.role)}${s.item_index > 0 ? ` (카드 ${s.item_index + 1})` : ""}${s.edited ? " · 고침" : ""}`, help: s.source_text ? `원문: ${s.source_text}` : "원문 없음" }}
        error={s.policy_issues[0] ?? null}
      >
        {(f) => <textarea {...f} rows={1} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} onBlur={() => dirty && send([{ op: "copy", slot_key: s.slot_key, text }])} />}
      </Field>
      <div className="panel-row">
        {/* 입력란을 벗어나면 저장(메일 제목과 같은 방식). AI 제안처럼 입력란 밖에서 채운 값은 저장 버튼으로 */}
        <button type="button" className="btn btn-small" disabled={!dirty} onClick={() => send([{ op: "copy", slot_key: s.slot_key, text }])}>
          {dirty ? "저장" : "저장됨"}
        </button>
        {s.copy_candidates.length > 0 && (
          <label className="inline-select">
            <span className="muted">다른 후보 카피로</span>
            <select value="" onChange={(e) => e.target.value && send([{ op: "copy_from", slot_key: s.slot_key, variant_id: e.target.value }])}>
              <option value="">고르기</option>
              {s.copy_candidates.map((c) => (
                <option key={c.variant_id} value={c.variant_id}>
                  {c.title}: {c.text.slice(0, 30)}
                </option>
              ))}
            </select>
          </label>
        )}
        <input className="input-inline" aria-label="AI 수정 요청" placeholder="AI 수정 요청(선택)" value={instruction} onChange={(e) => setInstruction(e.target.value)} />
        <button type="button" className="btn-text" disabled={suggest.isPending} onClick={() => suggest.mutate()}>
          AI 제안
        </button>
      </div>
    </div>
  );
}

function ImageSlotEditor({ p, s, send }: { p: ProjectView; s: SlotV; send: (ops: unknown[]) => void }) {
  const [crop, setCrop] = useState(s.crop ?? { x: 0, y: 0, w: 1, h: 1 });
  const [reason, setReason] = useState("");
  const toast = useToast();
  const qc = useQueryClient();
  const regen = useMutation({
    mutationFn: () => api.post(`/projects/${p.id}/assembly/regenerate-image`, { slot_key: s.slot_key, reason, expected_revision: p.revision }),
    onSuccess: () => {
      toast.info("이 이미지만 다시 만드는 작업을 시작했습니다.");
      setReason("");
      void qc.invalidateQueries({ queryKey: ["project", p.id] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "다시 만들지 못했습니다."),
  });
  const pct = (n: number) => Math.round(n * 100);
  return (
    <div className={`slot-edit${s.edited ? " is-edited" : ""}`}>
      <p className="slot-name">
        {roleLabel(s.role)}
        {s.item_index > 0 ? ` (카드 ${s.item_index + 1})` : ""} {s.upload_sha ? "· 업로드 사진" : ""} {s.edited ? "· 고침" : ""}
      </p>
      <div className="panel-row">
        {s.image_candidates.length > 0 && (
          <label className="inline-select">
            <span className="muted">다른 후보 이미지로</span>
            <select value="" onChange={(e) => e.target.value && send([{ op: "image_from", slot_key: s.slot_key, variant_id: e.target.value }])}>
              <option value="">고르기</option>
              {s.image_candidates.map((c) => (
                <option key={c.variant_id} value={c.variant_id}>
                  {c.title}
                </option>
              ))}
            </select>
          </label>
        )}
        {s.edited && (
          <button type="button" className="btn-text" onClick={() => send([{ op: "image_original", slot_key: s.slot_key }])}>
            원래대로
          </button>
        )}
        <label className="btn btn-small">
          사진 올리기
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              if (f.size > 5 * 1024 * 1024) return toast.error("장당 5MB 이하만 올릴 수 있습니다.");
              const r = new FileReader();
              r.onload = () => send([{ op: "image_upload", slot_key: s.slot_key, name: f.name.slice(0, 120), data_base64: String(r.result) }]);
              r.readAsDataURL(f);
            }}
          />
        </label>
      </div>
      <label className="range-row">
        <span className="muted">크기 {s.width_pct}%</span>
        <input type="range" min={30} max={100} step={5} defaultValue={s.width_pct} onMouseUp={(e) => send([{ op: "image_width", slot_key: s.slot_key, width_pct: Number((e.target as HTMLInputElement).value) }])} onKeyUp={(e) => send([{ op: "image_width", slot_key: s.slot_key, width_pct: Number((e.target as HTMLInputElement).value) }])} aria-label="이미지 크기" />
      </label>
      <details className="small">
        <summary>자르기</summary>
        <div className="crop-grid">
          {(["x", "y", "w", "h"] as const).map((k) => (
            <label key={k}>
              <span className="muted">{{ x: "왼쪽", y: "위", w: "폭", h: "높이" }[k]} %</span>
              <input type="number" min={k === "w" || k === "h" ? 5 : 0} max={100} value={pct(crop[k])} onChange={(e) => setCrop({ ...crop, [k]: Math.max(0, Math.min(100, Number(e.target.value))) / 100 })} />
            </label>
          ))}
        </div>
        <div className="panel-row">
          <button type="button" className="btn btn-small" onClick={() => send([{ op: "image_crop", slot_key: s.slot_key, crop }])}>
            자르기 적용
          </button>
          {s.crop && (
            <button type="button" className="btn-text" onClick={() => send([{ op: "image_crop", slot_key: s.slot_key, crop: null }])}>
              자르기 해제
            </button>
          )}
        </div>
      </details>
      <details className="small">
        <summary>이 이미지만 다시 만들기</summary>
        <Field help={{ label: "재생성 사유", placeholder: "예: 배경을 더 밝게", help: "필수. 조립 전용 이미지로 만들어 앞 단계 선택은 그대로 둡니다." }}>
          {(f) => <textarea {...f} rows={1} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />}
        </Field>
        <button type="button" className="btn btn-small" disabled={!reason.trim() || regen.isPending} onClick={() => regen.mutate()}>
          다시 만들기
        </button>
      </details>
    </div>
  );
}

function FreeEditor({ p, pod, send }: { p: ProjectView; pod: PodV; send: (ops: unknown[]) => void }) {
  const fl = pod.free_layers ?? { height: 400, background: "#ffffff", layers: [] };
  const [layers, setLayers] = useState<Layer[]>(fl.layers);
  const [height, setHeight] = useState(fl.height);
  const [alt, setAlt] = useState(pod.alt_text);
  const toast = useToast();
  useEffect(() => {
    setLayers(fl.layers);
    setHeight(fl.height);
  }, [pod.free_layers]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setAlt(pod.alt_text), [pod.alt_text]);
  const draft = useMutation({
    mutationFn: () => api.post<{ text: string }>(`/projects/${p.id}/assembly/suggest`, { pod_id: pod.pod_id }),
    onSuccess: (r) => setAlt(r.text),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "AI 초안을 받지 못했습니다."),
  });
  const up = (i: number, patch: Partial<Layer> | { style: Layer["style"] }) => setLayers((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <div className="free-editor">
      <p className="slot-name">자유 배치 레이어 (600px 기준 좌표)</p>
      <label className="range-row">
        <span className="muted">POD 높이</span>
        <input type="number" min={100} max={2400} value={height} onChange={(e) => setHeight(Number(e.target.value))} />
      </label>
      <table className="layer-table">
        <thead>
          <tr>
            <th scope="col">레이어</th>
            <th scope="col">x</th>
            <th scope="col">y</th>
            <th scope="col">폭</th>
            <th scope="col">높이</th>
            <th scope="col">글씨</th>
          </tr>
        </thead>
        <tbody>
          {layers.map((l, i) => (
            <tr key={l.id}>
              <td className="small">{l.kind === "image" ? "이미지" : roleLabel(pod.slots.find((s) => s.slot_key === l.slot_key)?.role ?? null)}</td>
              {(["x", "y", "w", "h"] as const).map((k) => (
                <td key={k}>
                  <input type="number" aria-label={`${l.id} ${k}`} value={l[k]} onChange={(e) => up(i, { [k]: Number(e.target.value) })} />
                </td>
              ))}
              <td>{l.kind === "text" && <input type="number" aria-label={`${l.id} 글씨 크기`} min={6} max={120} value={l.style?.font_size ?? 24} onChange={(e) => up(i, { style: { ...l.style, font_size: Number(e.target.value) } })} />}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="btn btn-small" onClick={() => send([{ op: "free_layers", pod_id: pod.pod_id, height, background: fl.background, layers }])}>
        레이어 저장
      </button>
      <Field help={{ label: "대체 텍스트(필수)", help: "이미지로 나가는 POD라 alt가 필요합니다. 300자 이하. 375px에서는 글씨가 600px의 0.625배로 보입니다." }} error={alt.trim() ? null : "대체 텍스트가 필요합니다."}>
        {(f) => <textarea {...f} rows={2} maxLength={300} value={alt} onChange={(e) => setAlt(e.target.value)} />}
      </Field>
      <div className="panel-row">
        <button type="button" className="btn btn-small" disabled={alt === pod.alt_text} onClick={() => send([{ op: "alt", pod_id: pod.pod_id, text: alt }])}>
          대체 텍스트 저장
        </button>
        <button type="button" className="btn-text" disabled={draft.isPending} onClick={() => draft.mutate()}>
          AI 초안
        </button>
      </div>
    </div>
  );
}

const FIELD_LABEL: Record<string, string> = {
  text: "카피",
  order: "POD 순서",
  image: "이미지",
  crop: "자르기",
  width_pct: "이미지 크기",
  layout: "배치",
  free_layers: "자유 배치",
  alt_text: "대체 텍스트",
  links: "링크",
};

/** 편집 기록의 대상(슬롯 키·POD id)을 화면 이름으로 */
function targetLabel(asm: AssemblyV, target: string): string {
  if (target === "$order") return "전체";
  if (target === "$subject") return "메일 제목";
  const pod = asm.pods.find((p) => p.pod_id === target);
  if (pod) return pod.label;
  for (const p of asm.pods) {
    const sl = p.slots.find((x) => x.slot_key === target);
    if (sl) return `${p.label} ${roleLabel(sl.role)}${sl.item_index > 0 ? ` (카드 ${sl.item_index + 1})` : ""}`;
  }
  return "삭제된 항목";
}

type EditV = AssemblyV["edits"][number];

/** 기존 조립 수정 op로 이전 값을 되돌리는 방법. 되돌릴 수 없는 종류(이미지 교체·링크)는 null */
function revertOps(e: EditV): unknown[] | null {
  const b = e.before as Record<string, unknown> | string | number | string[] | null;
  switch (e.field) {
    case "text":
      return typeof b === "string" ? [{ op: "copy", slot_key: e.target, text: b }] : null;
    case "order":
      return Array.isArray(b) ? [{ op: "order", order: b }] : null;
    case "crop":
      return [{ op: "image_crop", slot_key: e.target, crop: b ?? null }];
    case "width_pct":
      return [{ op: "image_width", slot_key: e.target, width_pct: typeof b === "number" ? b : 100 }];
    case "layout":
      return b && typeof b === "object" && !Array.isArray(b) ? [{ op: "layout", pod_id: e.target, ...b }] : null;
    case "alt_text":
      return [{ op: "alt", pod_id: e.target, text: typeof b === "string" ? b : "" }];
    case "free_layers":
      return b && typeof b === "object" && !Array.isArray(b) ? [{ op: "free_layers", pod_id: e.target, ...b }] : null;
    default:
      return null;
  }
}

/** 조립에서 고친 내용. 같은 항목의 가장 최근 수정만 되돌릴 수 있고, 되돌리기도 새 수정으로 기록됩니다. */
function EditHistory({ asm, busy, onRevert }: { asm: AssemblyV; busy: boolean; onRevert: (ops: unknown[]) => void }) {
  const latest = new Set<string>();
  const seen = new Set<string>();
  for (const e of [...asm.edits].sort((x, y) => y.at.localeCompare(x.at))) {
    const key = `${e.target}|${e.field}`;
    if (!seen.has(key)) {
      seen.add(key);
      latest.add(e.id);
    }
  }
  const show = (v: unknown) => (typeof v === "string" ? v.slice(0, 80) : null);
  return (
    <details className="history">
      <summary>조립에서 고친 내용 ({asm.edits.length})</summary>
      <ul className="plain-list">
        {asm.edits.map((e) => {
          const ops = latest.has(e.id) ? revertOps(e) : null;
          return (
            <li key={e.id} className="small edit-line">
              <span className="muted">{new Date(e.at).toLocaleString("ko-KR")}</span> {targetLabel(asm, e.target)} · {FIELD_LABEL[e.field] ?? e.field}
              {e.reviewer ? ` (${e.reviewer})` : ""}
              {show(e.after) !== null && <span>: {show(e.after)}</span>}
              {ops && (
                <button type="button" className="btn-text small" disabled={busy} onClick={() => onRevert(ops)}>
                  {show(e.before) !== null ? `이전 값("${show(e.before)!.slice(0, 20)}")으로 되돌리기` : "이전 값으로 되돌리기"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
