import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PRODUCT_CATEGORIES, canonicalJson, newFieldId } from "@crm/domain";
import { api, ApiError, BASE } from "../api";
import { Confirm } from "../components/Confirm";
import { Field } from "../components/Field";
import { StageGuide } from "../components/StageGuide";
import { useToast } from "../components/Toasts";
import { useDirty } from "../dirty";
import type { FeatureFieldView, ProductView, ProjectView } from "../types";

const ROLE_LABEL = { product: "제품 형태", color: "색상 마감", style: "조명·분위기" } as const;
const ROLE_HELP = {
  product: "외형 판단의 기준이 됩니다.",
  color: "색상 마감만 참고합니다.",
  style: "조명과 분위기만 참고합니다.",
} as const;
const WARNING_TEXT: Record<string, string> = {
  low_resolution: "해상도 낮음(긴 변 800px 미만)",
  blurry: "흐릿함",
  dark: "너무 어두움",
  extreme_aspect: "비율이 너무 김",
};
const STATUS_LABEL: Record<FeatureFieldView["status"], string> = { empty: "비어 있음", filled: "채움", not_visible: "이미지로 확인 불가", uncertain: "불확실" };
const SOURCE_LABEL: Record<string, string> = { image: "이미지", page_text: "페이지 글", human: "사람", category_default: "카테고리 기본", ai_proposal: "AI 제안" };
const MAX_BYTES = 5 * 1024 * 1024;

function useConfig() {
  return useQuery({ queryKey: ["config"], queryFn: () => api.get<{ providers: { text: boolean; vision: boolean; image: boolean } }>("/config") });
}

function usePost(p: ProjectView) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => api.post<{ project: ProjectView; result?: unknown }>(`/projects/${p.id}${path}`, body),
    onSuccess: (r) => {
      qc.setQueryData(["project", p.id], r.project);
      void qc.invalidateQueries({ queryKey: ["projects"] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "요청을 처리하지 못했습니다."),
  });
}

const fileToBase64 = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("파일을 읽지 못했습니다."));
    r.readAsDataURL(f);
  });

const refSrc = (projectId: string, refId: string) => `${BASE}/api/projects/${projectId}/references/${refId}`;
const hasImageResults = (p: ProjectView) => !!p.stages.find((s) => s.stage === "image")?.generation;

/** 여러 장을 한 번에 골라도 한 장씩 차례로 올립니다(요청당 8MB 한도). */
function Uploader({ label, remaining, onUpload, disabled }: { label: string; remaining: number; onUpload: (name: string, data: string) => Promise<void>; disabled?: boolean }) {
  const [progress, setProgress] = useState<string | null>(null);
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="uploader">
      <input
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        className="sr-only"
        id={`up-${label}`}
        disabled={disabled || remaining <= 0}
        onChange={async (e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length > remaining) toast.error(`${remaining}장까지만 더 올릴 수 있어 앞의 ${remaining}장만 올립니다.`);
          const list = files.slice(0, remaining);
          for (const [i, f] of list.entries()) {
            if (f.size > MAX_BYTES) {
              toast.error(`${f.name}: 장당 5MB 이하만 올릴 수 있습니다.`);
              continue;
            }
            setProgress(`${i + 1}/${list.length}장 올리는 중`);
            try {
              await onUpload(f.name.slice(0, 120), await fileToBase64(f));
            } catch {
              /* 오류 알림은 요청 쪽에서 */
            }
          }
          setProgress(null);
        }}
      />
      <label htmlFor={`up-${label}`} className={`btn btn-small${disabled || remaining <= 0 ? " btn-disabled" : ""}`} aria-disabled={disabled || remaining <= 0}>
        {label}
      </label>
      <span className="muted" role="status">
        {progress ?? (remaining > 0 ? `${remaining}장 더 올릴 수 있음. JPG·PNG·WebP, 장당 5MB` : "더 올릴 수 없습니다.")}
      </span>
    </div>
  );
}

export function FeaturesStage({ p }: { p: ProjectView }) {
  const config = useConfig();
  const needing = new Set(p.products_needing_features);
  const imagePods = p.pods.filter((pod) => p.slots.some((s) => s.pod_id === pod.id && s.kind === "image"));
  return (
    <>
      <div className="step-head">
        <h1 id="step-title">제품 특징</h1>
        <p className="received">전달받은 데이터: 제품 {p.products.length}개, 이미지가 있는 POD {imagePods.length}개</p>
      </div>
      <StageGuide
        stage="features"
        human="제품마다 레퍼런스 사진을 올리고 역할을 정합니다. 외형 특징 필드를 정리하고 값을 확인한 뒤 확정합니다."
        ai="제품명으로 필드를 제안하고(텍스트 1회), 레퍼런스 사진에서 보이는 것만 채웁니다(비전 1회). 치수·재질·공식 색상명은 추정하지 않습니다."
        note="확정한 특징은 이미지 프롬프트와 이미지 검사의 기준이 됩니다. 확정한 뒤 바꾸면 그 제품이 들어간 이미지만 다시 만들어야 합니다."
      />
      {p.image_gate.length > 0 ? (
        <div className="notice notice-caution">
          <p>이미지 단계로 가기 전에 할 일</p>
          <ul className="plain-list">
            {p.image_gate.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
        </div>
      ) : (
        needing.size > 0 && <p className="notice notice-ok">이미지 생성에 필요한 제품 특징이 모두 확정되었습니다.</p>
      )}
      {p.products.map((pr) => (
        <ProductSection key={pr.id} p={p} pr={pr} needed={needing.has(pr.key)} providers={config.data?.providers} />
      ))}
      {imagePods.length > 0 && <PodStyleSection p={p} pods={imagePods} />}
    </>
  );
}

function ProductSection({ p, pr, needed, providers }: { p: ProjectView; pr: ProductView; needed: boolean; providers?: { text: boolean; vision: boolean } }) {
  const post = usePost(p);
  const [confirm, setConfirm] = useState<null | { title: string; body: string; run: () => void }>(null);
  const guarded = (title: string, run: () => void) => (hasImageResults(p) ? setConfirm({ title, body: "결과가 있습니다. 이 제품이 들어간 이미지는 다시 만들어야 하고 최종 승인이 취소됩니다.", run }) : run());
  const refPath = `/products/${pr.id}/references`;
  const category = PRODUCT_CATEGORIES.find((c) => c.key === pr.category)?.label ?? pr.category;
  const conf = pr.features.confirmed;

  return (
    <section className="section product-section" aria-labelledby={`pr-${pr.id}`}>
      <div className="product-head">
        <h2 id={`pr-${pr.id}`}>
          {pr.name} <span className="muted">{category}</span>
        </h2>
        <p className={`product-status${conf && !pr.features.draft_differs ? " ok" : ""}`}>
          {!needed ? "이미지에 연결되지 않아 확정하지 않아도 됩니다" : conf ? (pr.features.draft_differs ? "편집 중: 확정본과 다릅니다" : "특징 확정됨") : "특징 미확정"}
        </p>
      </div>

      <h3>레퍼런스 사진</h3>
      <p className="section-note">제품 형태 사진이 1장 이상 필요합니다. 역할: 제품 형태는 외형 기준, 색상 마감은 색만, 조명·분위기는 분위기만 참고합니다.</p>
      {pr.references.length > 0 && (
        <ul className="ref-grid">
          {pr.references.map((r) => (
            <li key={r.id} className="ref">
              <img src={refSrc(p.id, r.id)} alt={`${pr.name} 레퍼런스: ${r.name}`} loading="lazy" />
              <p className="ref-name" title={r.name}>
                {r.name}
              </p>
              {r.quality_warnings.length > 0 && <p className="ref-warn">⚠ 사진 품질 확인: {r.quality_warnings.map((w) => WARNING_TEXT[w] ?? w).join(", ")}</p>}
              <label className="ref-role">
                <span className="sr-only">역할</span>
                <select value={r.role} onChange={(e) => guarded("역할을 바꿀까요?", () => post.mutate({ path: refPath, body: { action: "role", ref_id: r.id, role: e.target.value } }))}>
                  {(Object.keys(ROLE_LABEL) as (keyof typeof ROLE_LABEL)[]).map((k) => (
                    <option key={k} value={k}>
                      {ROLE_LABEL[k]}
                    </option>
                  ))}
                </select>
              </label>
              <p className="muted ref-help">{ROLE_HELP[r.role]}</p>
              <button type="button" className="btn-text btn-danger" onClick={() => guarded("레퍼런스를 삭제할까요?", () => post.mutate({ path: refPath, body: { action: "remove", ref_id: r.id } }))}>
                삭제
              </button>
            </li>
          ))}
        </ul>
      )}
      <Uploader
        label={`${pr.name} 사진 올리기`}
        remaining={6 - pr.references.length}
        onUpload={async (name, data) => {
          await post.mutateAsync({ path: refPath, body: { action: "add", name, data_base64: data, role: "product" } });
        }}
      />
      {pr.references.length > 0 && <p className="section-note">레퍼런스를 바꾸면 이 제품의 특징 초안이 지워지고, 이 제품이 들어간 이미지는 다시 만들어야 합니다.</p>}

      <FeatureEditor key={pr.features.draft?.id ?? "none"} p={p} pr={pr} providers={providers} post={post} />

      <Confirm
        open={!!confirm}
        title={confirm?.title ?? ""}
        confirmLabel="진행"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          confirm?.run();
          setConfirm(null);
        }}
      >
        <p>{confirm?.body}</p>
      </Confirm>
    </section>
  );
}

function FeatureEditor({
  p,
  pr,
  providers,
  post,
}: {
  p: ProjectView;
  pr: ProductView;
  providers?: { text: boolean; vision: boolean };
  post: ReturnType<typeof usePost>;
}) {
  const draft = pr.features.draft;
  const [fields, setFields] = useState<FeatureFieldView[]>(() => draft?.fields ?? []);
  const [uncertainties, setUncertainties] = useState(draft?.uncertainties ?? "");
  const [instruction, setInstruction] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const { setDirty } = useDirty();
  const toast = useToast();
  const base = `/products/${pr.id}`;
  const dirty = useMemo(() => !!draft && canonicalJson({ f: fields, u: uncertainties }) !== canonicalJson({ f: draft.fields, u: draft.uncertainties }), [fields, uncertainties, draft]);
  useEffect(() => {
    setDirty(dirty);
    return () => setDirty(false);
  }, [dirty, setDirty]);

  const update = (i: number, patch: Partial<FeatureFieldView>) => setFields((fs) => fs.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const save = async () => {
    try {
      await post.mutateAsync({ path: `${base}/features`, body: { fields: fields.map(({ id, label, value, status, source }) => ({ id, label, value, status, source })), uncertainties, expected_revision: p.revision } });
      toast.info("특징 초안을 저장했습니다.");
      return true;
    } catch {
      return false;
    }
  };
  const run = async (path: string, body: unknown, done: string) => {
    if (dirty && !(await save())) return;
    try {
      await post.mutateAsync({ path, body });
      toast.info(done);
    } catch {
      /* 알림은 usePost */
    }
  };

  if (!draft) {
    return (
      <div className="feature-empty">
        <h3>외형 특징 필드</h3>
        <p className="section-note">먼저 이 제품의 외형을 설명할 필드 목록을 만듭니다. 만든 뒤 사람이 필드를 추가·삭제·이름 변경할 수 있습니다.</p>
        <div className="actions actions-start">
          <button
            type="button"
            className="btn btn-primary"
            disabled={!providers?.text || post.isPending}
            title={providers?.text ? undefined : "텍스트 AI 제공자가 설정되지 않았습니다."}
            onClick={() => void run(`${base}/feature-fields`, { mode: "ai" }, "필드를 제안받았습니다.")}
          >
            AI로 필드 제안
          </button>
          <button type="button" className="btn" disabled={post.isPending} onClick={() => void run(`${base}/feature-fields`, { mode: "category" }, "카테고리 기본 필드를 채웠습니다.")}>
            카테고리 기본 필드로 시작
          </button>
        </div>
        {!providers?.text && <p className="muted">AI 제공자가 설정되지 않아 카테고리 기본 필드로 시작할 수 있습니다.</p>}
      </div>
    );
  }

  const canFill = pr.references.length > 0 && !!providers?.vision;
  const problems = [...pr.features.confirm_problems, ...(dirty ? ["저장하지 않은 변경이 있습니다."] : [])];
  return (
    <div className="feature-editor">
      <h3>외형 특징 필드</h3>
      {!draft.references_current && <p className="notice notice-caution">레퍼런스가 바뀐 뒤의 초안입니다. 이미지로 다시 채우세요.</p>}
      <table className="feature-table">
        <thead>
          <tr>
            <th scope="col">필드</th>
            <th scope="col">값</th>
            <th scope="col">상태</th>
            <th scope="col">
              <span className="sr-only">삭제</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {fields.map((f, i) => (
            <tr key={f.id}>
              <td>
                <input aria-label="필드 이름" value={f.label} maxLength={40} onChange={(e) => update(i, { label: e.target.value })} />
                <span className="muted src">{SOURCE_LABEL[f.source] ?? f.source}</span>
              </td>
              <td>
                <input
                  aria-label={`${f.label} 값`}
                  value={f.value}
                  maxLength={500}
                  placeholder={f.status === "not_visible" ? "이미지로 확인 불가" : "보이는 대로 적기"}
                  disabled={f.status === "not_visible"}
                  onChange={(e) => update(i, { value: e.target.value, status: e.target.value && f.status === "empty" ? "filled" : f.status })}
                />
              </td>
              <td>
                <select aria-label={`${f.label} 상태`} value={f.status} onChange={(e) => update(i, { status: e.target.value as FeatureFieldView["status"], ...(e.target.value === "not_visible" ? { value: "" } : {}) })}>
                  {(Object.keys(STATUS_LABEL) as FeatureFieldView["status"][]).map((s) => (
                    <option key={s} value={s}>
                      {STATUS_LABEL[s]}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <button type="button" className="btn-text btn-danger" disabled={fields.length <= 1} onClick={() => setFields((fs) => fs.filter((_, j) => j !== i))}>
                  삭제
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="btn btn-small" disabled={fields.length >= 20} onClick={() => setFields((fs) => [...fs, { id: newFieldId(), label: "", value: "", status: "empty", source: "human" }])}>
        필드 추가
      </button>
      <Field help={{ label: "확인할 수 없는 내용", placeholder: "예: 측면 버튼 위치는 사진마다 달라 확인 불가", help: "충돌하거나 보이지 않는 내용을 모읍니다. 2000자 이하." }}>
        {(a) => <textarea {...a} rows={2} maxLength={2000} value={uncertainties} onChange={(e) => setUncertainties(e.target.value)} />}
      </Field>

      <div className="feature-actions">
        <button type="button" className="btn" disabled={!dirty || post.isPending} onClick={() => void save()}>
          초안 저장
        </button>
        <button
          type="button"
          className="btn"
          disabled={!canFill || post.isPending}
          title={!pr.references.length ? "레퍼런스 사진을 먼저 올리세요." : !providers?.vision ? "비전 AI 제공자가 설정되지 않았습니다." : undefined}
          onClick={() => void run(`${base}/analyze`, {}, "레퍼런스 사진으로 특징을 채웠습니다.")}
        >
          {post.isPending ? "요청 중" : "사진으로 채우기"}
        </button>
        {pr.features.draft_differs && pr.features.confirmed && (
          <button
            type="button"
            className="btn-text"
            onClick={() => {
              setFields(pr.features.confirmed!.fields);
              setUncertainties(pr.features.confirmed!.uncertainties);
            }}
          >
            확정본으로 되돌리기
          </button>
        )}
      </div>
      {draft.phase === "filled" && (
        <Field help={{ label: "AI에 수정 요청", placeholder: "예: 힌지 모양을 다시 봐 주세요", help: "요청과 관련된 필드만 고칩니다. 비전 호출 1회." }}>
          {(a) => (
            <div className="input-with-button">
              <input {...a} maxLength={1000} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
              <button
                type="button"
                className="btn"
                disabled={!instruction.trim() || !canFill || post.isPending}
                onClick={() => void run(`${base}/analyze`, { instruction }, "요청한 필드를 고쳤습니다.").then(() => setInstruction(""))}
              >
                요청
              </button>
            </div>
          )}
        </Field>
      )}

      <div className="confirm-box">
        {problems.length > 0 && (
          <ul className="plain-list muted">
            {problems.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        )}
        <button type="button" className="btn btn-primary" disabled={problems.length > 0 || post.isPending} onClick={() => (pr.features.confirmed && hasImageResults(p) ? setConfirmOpen(true) : void run(`${base}/confirm`, { expected_revision: p.revision }, "특징을 확정했습니다."))}>
          특징 확정
        </button>
      </div>
      <Confirm
        open={confirmOpen}
        title="특징을 다시 확정할까요?"
        confirmLabel="확정"
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          void run(`${base}/confirm`, { expected_revision: p.revision }, "특징을 확정했습니다.");
        }}
      >
        <p>값이 이전 확정본과 다르면 이 제품이 들어간 이미지만 다시 만들어야 하고 최종 승인이 취소됩니다.</p>
      </Confirm>
    </div>
  );
}

function PodStyleSection({ p, pods }: { p: ProjectView; pods: ProjectView["pods"] }) {
  const post = usePost(p);
  const [confirm, setConfirm] = useState<null | (() => void)>(null);
  const guarded = (run: () => void) => (hasImageResults(p) ? setConfirm(() => run) : run());
  return (
    <section className="section" aria-labelledby="pod-style">
      <h2 id="pod-style">POD 연출 레퍼런스</h2>
      <p className="section-note">POD마다 3장까지. 구도·배경·조명·분위기만 참고하고, 제품 외형과 색상은 제품 레퍼런스를 따릅니다. 바꾸면 이미지 단계 결과가 이력으로 이동합니다.</p>
      {pods.map((pod) => {
        const refs = p.pod_style_references.filter((r) => r.pod_id === pod.id);
        return (
          <div key={pod.id} className="pod-style">
            <h3>{pod.label}</h3>
            {refs.length > 0 && (
              <ul className="ref-grid">
                {refs.map((r) => (
                  <li key={r.id} className="ref">
                    <img src={refSrc(p.id, r.id)} alt={`${pod.label} 연출 레퍼런스: ${r.name}`} loading="lazy" />
                    <p className="ref-name">{r.name}</p>
                    {r.quality_warnings.length > 0 && <p className="ref-warn">⚠ 사진 품질 확인: {r.quality_warnings.map((w) => WARNING_TEXT[w] ?? w).join(", ")}</p>}
                    <button type="button" className="btn-text btn-danger" onClick={() => guarded(() => post.mutate({ path: "/pod-references", body: { action: "remove", ref_id: r.id } }))}>
                      삭제
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <Uploader label={`${pod.label} 연출 사진 올리기`} remaining={3 - refs.length} onUpload={async (name, data) => void (await post.mutateAsync({ path: "/pod-references", body: { action: "add", pod_id: pod.id, name, data_base64: data } }))} />
          </div>
        );
      })}
      <Confirm
        open={!!confirm}
        title="연출 레퍼런스를 바꿀까요?"
        confirmLabel="진행"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          confirm?.();
          setConfirm(null);
        }}
      >
        <p>이미지 단계의 결과와 선택이 이력으로 이동하고 최종 승인이 취소됩니다.</p>
      </Confirm>
    </section>
  );
}
