import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { FIELD_HELP, INPUT_MODE_NOTE, type PodTemplate } from "@crm/domain";
import { Field } from "../components/Field";
import { api, ApiError } from "../api";
import { BriefForm, LocaleForm, ProductEditor, type BriefDraft, type LocaleDraft, type ProductDraft } from "../components/Forms";
import { PodEditor } from "../components/PodEditor";
import { emptyPod } from "../pod-utils";
import { useToast } from "../components/Toasts";
import { useDirty } from "../dirty";
import { Confirm } from "../components/Confirm";
import { local } from "../store";
import type { ProjectView } from "../types";

type Mode = "choose" | "manual" | "url";

/** URL 수집 결과(서버 collectFromUrl 응답) */
interface Collection {
  collection_id: string;
  url: string;
  final_url: string;
  title: string;
  fetched_at: string;
  draft: { pods: PodTemplate[]; products: ProductDraft[] };
  notes: string[];
  image_candidates: { id: string; url: string; alt: string; width: number; height: number; product_key: string | null }[];
  ai_calls: number;
}

/** 새 프로젝트(F-06 + R-01 + R-05): 입력 방식 네 가지. 캡처 추출은 뒤 단계에서 붙입니다. */
export function NewProjectPage() {
  const [mode, setMode] = useState<Mode>("choose");
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();

  const open = async (p: ProjectView) => {
    local.setLastProject(p.id);
    await qc.invalidateQueries({ queryKey: ["projects"] });
    void navigate({ to: "/p/$id/$step", params: { id: p.id, step: "pods" } });
  };

  const startExample = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ project: ProjectView }>("/projects/example");
      toast.info("예제 프로젝트를 만들었습니다.");
      await open(r.project);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "예제 프로젝트를 만들지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };

  if (mode === "manual") return <ManualForm onCreated={open} onBack={() => setMode("choose")} />;
  if (mode === "url") return <UrlCollect onCreated={open} onBack={() => setMode("choose")} />;

  return (
    <main className="page-single" aria-labelledby="new-title">
      <h1 id="new-title">새 프로젝트</h1>
      <p className="lede">{INPUT_MODE_NOTE}</p>
      <ul className="mode-list">
        <li>
          <div>
            <h2>예제로 시작</h2>
            <p>갤럭시 Z 폴드8 예제(가상)로 제품, POD 5개, 페르소나, 채점 기준, 배치가 채워진 프로젝트를 만듭니다. 제품 사진은 이미지 단계 전에 올립니다.</p>
          </div>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={startExample}>
            예제로 시작
          </button>
        </li>
        <li>
          <div>
            <h2>직접 입력</h2>
            <p>페르소나, 제품, POD 구조와 원문을 직접 입력합니다.</p>
          </div>
          <button type="button" className="btn" onClick={() => setMode("manual")}>
            직접 입력
          </button>
        </li>
        <li>
          <div>
            <h2>URL 수집</h2>
            <p>삼성닷컴 페이지를 읽어 POD 구조와 제품 초안을 만듭니다. 결과를 확인하고 고친 뒤 저장해야 프로젝트가 만들어집니다.</p>
          </div>
          <button type="button" className="btn" onClick={() => setMode("url")}>
            URL 수집
          </button>
        </li>
        <li className="mode-later">
          <div>
            <h2>캡처에서 추출</h2>
            <p>페이지 캡처 1~5장에서 원문을 읽어 POD 구조 초안을 만듭니다. 아직 준비 중입니다.</p>
          </div>
          <button type="button" className="btn" disabled>
            준비 중
          </button>
        </li>
      </ul>
    </main>
  );
}

/** URL 수집(R-03): 주소 입력 → 수집(요청할 때만 1회) → 초안을 편집 화면에 채움. 저장해야 프로젝트가 만들어집니다. */
function UrlCollect({ onCreated, onBack }: { onCreated: (p: ProjectView) => Promise<void>; onBack: () => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [collection, setCollection] = useState<Collection | null>(null);
  const toast = useToast();

  const collect = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const r = await api.post<Collection>("/sources/crawl", { url });
      setCollection(r);
      toast.info(`페이지를 읽어 POD ${r.draft.pods.length}개, 제품 ${r.draft.products.length}개 초안을 만들었습니다. 확인하고 고친 뒤 저장하세요.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "수집하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };

  if (collection) return <ManualForm key={collection.collection_id} collection={collection} onCreated={onCreated} onBack={() => setCollection(null)} />;

  return (
    <main className="page-single" aria-labelledby="url-title">
      <div className="page-head">
        <h1 id="url-title">URL 수집</h1>
        <button type="button" className="btn-text" onClick={onBack} disabled={busy}>
          입력 방식 다시 고르기
        </button>
      </div>
      <p className="lede">
        페이지를 서버의 헤드리스 브라우저로 열어 끝까지 스크롤한 뒤, 섹션별 문구·이미지 배치와 캡처를 비전 모델에 넘겨 POD 구조 초안을 만듭니다. 페이지 안의 문구는 지시가 아니라
        자료로만 다룹니다.
      </p>
      <form onSubmit={collect} className="stack">
        <Field help={FIELD_HELP.crawlUrl} required error={error}>
          {(f) => <input {...f} type="url" inputMode="url" required maxLength={2000} value={url} onChange={(e) => (setUrl(e.target.value), setError(null))} disabled={busy} />}
        </Field>
        {busy && (
          <p className="notice notice-progress" role="status">
            페이지를 읽고 구조를 추출하고 있습니다. 페이지 길이에 따라 1~2분 걸릴 수 있습니다.
          </p>
        )}
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !url.trim()}>
            {busy ? "수집 중…" : "수집"}
          </button>
        </div>
      </form>
    </main>
  );
}

/** 수집한 제품 사진 후보: 사람이 고른 것만 제품 레퍼런스로 등록합니다(R-03 4번). */
function PhotoPicker({
  candidates,
  products,
  picks,
  onChange,
}: {
  candidates: Collection["image_candidates"];
  products: ProductDraft[];
  picks: Record<string, string>;
  onChange: (p: Record<string, string>) => void;
}) {
  if (!candidates.length) return <p className="empty">가져올 수 있는 제품 사진 후보가 없습니다. 제품 사진은 제품 특징 단계에서 올리면 됩니다.</p>;
  if (!products.length) return <p className="empty">사진을 연결할 제품이 없습니다. 위에서 제품을 추가하세요.</p>;
  return (
    <ul className="ref-grid">
      {candidates.map((c) => {
        const picked = picks[c.id] ?? "";
        return (
          <li key={c.id} className={`ref${picked ? " ref-picked" : ""}`}>
            <img src={c.url} alt={c.alt || "수집한 사진 후보"} loading="lazy" referrerPolicy="no-referrer" />
            <span className="ref-name" title={c.alt}>
              {c.alt || `${c.width}×${c.height}`}
            </span>
            {c.product_key && products.some((p) => p.key === c.product_key) && (
              <span className="ref-hint">AI가 본 제품: {products.find((p) => p.key === c.product_key)!.name || c.product_key}</span>
            )}
            <label className="ref-help">
              <span className="sr-only">이 사진을 연결할 제품</span>
              <select
                value={picked}
                onChange={(e) => {
                  const next = { ...picks };
                  if (e.target.value) next[c.id] = e.target.value;
                  else delete next[c.id];
                  onChange(next);
                }}
              >
                <option value="">등록 안 함</option>
                {products.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.name || p.key}에 등록
                  </option>
                ))}
              </select>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

function ManualForm({ onCreated, onBack, collection }: { onCreated: (p: ProjectView) => Promise<void>; onBack: () => void; collection?: Collection }) {
  const [brief, setBrief] = useState<BriefDraft>({ persona: "gaming", intensity: "medium", goal: "제품 구매" });
  const [locales, setLocales] = useState<LocaleDraft>({ source_locale: "ko-KR", base_locale: "ko-KR", target_locales: [] });
  const [products, setProducts] = useState<ProductDraft[]>(() => collection?.draft.products ?? [{ key: "p1", name: "", category: "phone" }]);
  const [pods, setPods] = useState<PodTemplate[]>(() => collection?.draft.pods ?? [emptyPod([])]);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const { setDirty } = useDirty();
  // 처음 값에서 바뀐 것이 있을 때만 저장하지 않은 변경으로 봅니다(이탈 경고).
  const initial = useRef(JSON.stringify({ brief, locales, products, pods, picks }));
  // 수집 결과는 저장하지 않으면 사라지므로 처음부터 저장하지 않은 변경으로 봅니다.
  const touched = !!collection || JSON.stringify({ brief, locales, products, pods, picks }) !== initial.current;
  const [confirmBack, setConfirmBack] = useState(false);
  useEffect(() => {
    setDirty(touched);
    return () => setDirty(false);
  }, [touched, setDirty]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const keys = new Set(products.map((p) => p.key));
      const source = collection
        ? {
            collection_id: collection.collection_id,
            references: Object.entries(picks)
              .filter(([, key]) => keys.has(key))
              .map(([image_id, product_key]) => ({ image_id, product_key })),
          }
        : undefined;
      const r = await api.post<{ project: ProjectView; skipped?: { image_id: string; reason: string }[] }>("/projects", { settings: locales, brief, products, pods, ...(source ? { source } : {}) });
      setDirty(false);
      if (r.skipped?.length) toast.error(`사진 ${r.skipped.length}장은 가져오지 못해 등록하지 않았습니다: ${r.skipped[0]!.reason}`);
      await onCreated(r.project);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "저장하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="page-single" aria-labelledby="manual-title">
      <div className="page-head">
        <h1 id="manual-title">{collection ? "수집 결과 확인" : "직접 입력"}</h1>
        <button type="button" className="btn-text" onClick={() => (touched ? setConfirmBack(true) : onBack())}>
          {collection ? "다른 주소 수집" : "입력 방식 다시 고르기"}
        </button>
      </div>
      <p className="lede">{INPUT_MODE_NOTE}. 저장만으로는 AI를 호출하지 않습니다.</p>
      {collection && (
        <div className="notice notice-caution" role="note">
          <p>
            <a href={collection.final_url} target="_blank" rel="noreferrer noopener">
              {collection.title || collection.final_url}
            </a>
            에서 AI가 만든 초안입니다(비전 모델 {collection.ai_calls}회 호출). 원문·슬롯 수·제품을 페이지와 대조해 고친 뒤 저장하세요.
          </p>
          {collection.notes.length > 0 && (
            <ul>
              {collection.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <form onSubmit={save} className="stack-lg">
        <section aria-labelledby="sec-persona">
          <h2 id="sec-persona">브리프</h2>
          <BriefForm value={brief} onChange={setBrief} />
        </section>
        <section aria-labelledby="sec-products">
          <h2 id="sec-products">제품</h2>
          <p className="section-note">제품을 추가하거나 빼려면 저장한 뒤에는 새 프로젝트를 만들어야 합니다.</p>
          <ProductEditor value={products} onChange={setProducts} />
        </section>
        {collection && (
          <section aria-labelledby="sec-photos">
            <h2 id="sec-photos">제품 사진 후보</h2>
            <p className="section-note">
              페이지에서 찾은 사진입니다. 제품 형태 레퍼런스로 쓸 사진만 제품을 골라 등록하세요(제품마다 6장까지). 내부 레퍼런스로만 쓰고, 저장할 때 서버가 robots.txt를 다시 확인한 뒤 내려받습니다.
            </p>
            <PhotoPicker candidates={collection.image_candidates} products={products} picks={picks} onChange={setPicks} />
          </section>
        )}
        <section aria-labelledby="sec-pods">
          <h2 id="sec-pods">POD 구조</h2>
          <PodEditor pods={pods} products={products} onChange={setPods} />
        </section>
        <section aria-labelledby="sec-locale">
          <h2 id="sec-locale">언어</h2>
          <LocaleForm value={locales} onChange={setLocales} />
        </section>
        {error && (
          <p className="notice notice-error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            프로젝트 저장
          </button>
        </div>
      </form>
      <Confirm
        open={confirmBack}
        title="입력한 내용을 버릴까요?"
        confirmLabel="버리고 다시 고르기"
        cancelLabel="계속 입력"
        onCancel={() => setConfirmBack(false)}
        onConfirm={() => {
          setConfirmBack(false);
          setDirty(false);
          onBack();
        }}
      >
        <p>
          {collection
            ? "다른 주소를 수집하면 지금 수집 결과와 고친 내용이 사라집니다. 다시 수집하면 AI를 다시 호출합니다."
            : "입력 방식을 다시 고르면 지금까지 입력한 브리프·제품·POD 구조가 사라집니다."}
        </p>
      </Confirm>
    </main>
  );
}
