import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { INPUT_MODE_NOTE, type PodTemplate } from "@crm/domain";
import { api, ApiError } from "../api";
import { BriefForm, LocaleForm, ProductEditor, type BriefDraft, type LocaleDraft, type ProductDraft } from "../components/Forms";
import { PodEditor } from "../components/PodEditor";
import { emptyPod } from "../pod-utils";
import { useToast } from "../components/Toasts";
import { useDirty } from "../dirty";
import { Confirm } from "../components/Confirm";
import { local } from "../store";
import type { ProjectView } from "../types";

type Mode = "choose" | "manual";

/** 새 프로젝트(F-06 + R-01 + R-05): 입력 방식 네 가지. URL 수집·캡처 추출은 뒤 단계에서 붙입니다. */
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
        <li className="mode-later">
          <div>
            <h2>URL 수집</h2>
            <p>삼성닷컴 페이지를 읽어 POD 구조 초안을 만듭니다. 아직 준비 중입니다.</p>
          </div>
          <button type="button" className="btn" disabled>
            준비 중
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

function ManualForm({ onCreated, onBack }: { onCreated: (p: ProjectView) => Promise<void>; onBack: () => void }) {
  const [brief, setBrief] = useState<BriefDraft>({ persona: "gaming", intensity: "medium", goal: "제품 구매" });
  const [locales, setLocales] = useState<LocaleDraft>({ source_locale: "ko-KR", base_locale: "ko-KR", target_locales: [] });
  const [products, setProducts] = useState<ProductDraft[]>([{ key: "p1", name: "", category: "phone" }]);
  const [pods, setPods] = useState<PodTemplate[]>(() => [emptyPod([])]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { setDirty } = useDirty();
  // 처음 값에서 바뀐 것이 있을 때만 저장하지 않은 변경으로 봅니다(이탈 경고).
  const initial = useRef(JSON.stringify({ brief, locales, products, pods }));
  const touched = JSON.stringify({ brief, locales, products, pods }) !== initial.current;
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
      const r = await api.post<{ project: ProjectView }>("/projects", { settings: locales, brief, products, pods });
      setDirty(false);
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
        <h1 id="manual-title">직접 입력</h1>
        <button type="button" className="btn-text" onClick={() => (touched ? setConfirmBack(true) : onBack())}>
          입력 방식 다시 고르기
        </button>
      </div>
      <p className="lede">{INPUT_MODE_NOTE}. 저장만으로는 AI를 호출하지 않습니다.</p>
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
        <p>입력 방식을 다시 고르면 지금까지 입력한 브리프·제품·POD 구조가 사라집니다.</p>
      </Confirm>
    </main>
  );
}
