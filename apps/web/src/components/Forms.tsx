import { FIELD_HELP, LOCALE_POLICIES, PERSONA_PRESETS, PRODUCT_CATEGORIES, type CallEstimate } from "@crm/domain";
import { Field, HelpLine } from "./Field";

export interface BriefDraft {
  persona: "gaming" | "fashion" | "work" | "custom";
  persona_description?: string;
  persona_keywords?: string;
  intensity: "low" | "medium" | "high";
  goal: "제품 구매";
}

const INTENSITY = [
  { key: "low", label: "낮음" },
  { key: "medium", label: "보통" },
  { key: "high", label: "높음" },
] as const;

export function BriefForm({ value, onChange, errors = {} }: { value: BriefDraft; onChange: (v: BriefDraft) => void; errors?: Record<string, string> }) {
  const set = (patch: Partial<BriefDraft>) => onChange({ ...value, ...patch });
  return (
    <div className="form-grid">
      <fieldset className="choice-group">
        <legend>{FIELD_HELP.persona.label}</legend>
        <HelpLine help={FIELD_HELP.persona} />
        {[...PERSONA_PRESETS.map((p) => ({ key: p.key, label: p.label, desc: p.description })), { key: "custom" as const, label: "직접 작성", desc: "아래에 페르소나를 직접 설명합니다." }].map((p) => (
          <label key={p.key} className="choice">
            <input type="radio" name="persona" checked={value.persona === p.key} onChange={() => set({ persona: p.key })} />
            <span>
              <strong>{p.label}</strong>
              {/* 고른 페르소나의 설명만 보여 줍니다(나머지는 이름만) */}
              {value.persona === p.key && <span className="choice-desc">{p.desc}</span>}
            </span>
          </label>
        ))}
      </fieldset>
      {value.persona === "custom" && (
        <>
          <Field help={FIELD_HELP.personaDescription} required error={errors.persona_description} onFillExample={(ex) => set({ persona_description: ex })}>
            {(p) => <textarea {...p} rows={4} maxLength={2000} value={value.persona_description ?? ""} onChange={(e) => set({ persona_description: e.target.value })} />}
          </Field>
          <Field help={FIELD_HELP.personaKeywords}>
            {(p) => <input {...p} maxLength={300} value={value.persona_keywords ?? ""} onChange={(e) => set({ persona_keywords: e.target.value })} />}
          </Field>
        </>
      )}
      <fieldset className="choice-group choice-inline">
        <legend>{FIELD_HELP.intensity.label}</legend>
        {INTENSITY.map((i) => (
          <label key={i.key} className="choice">
            <input type="radio" name="intensity" checked={value.intensity === i.key} onChange={() => set({ intensity: i.key })} />
            <span>{i.label}</span>
          </label>
        ))}
        <HelpLine help={FIELD_HELP.intensity} />
      </fieldset>
    </div>
  );
}

export interface LocaleDraft {
  source_locale: string;
  base_locale: string;
  target_locales: string[];
}
const LOCALE_LABEL: Record<string, string> = { "ko-KR": "한국어 (ko-KR)", "en-US": "영어 (en-US)" };
const LOCALES = Object.keys(LOCALE_POLICIES);

export function LocaleForm({ value, onChange }: { value: LocaleDraft; onChange: (v: LocaleDraft) => void }) {
  const set = (patch: Partial<LocaleDraft>) => onChange({ ...value, ...patch });
  return (
    <div className="form-grid form-cols">
      <Field help={FIELD_HELP.sourceLocale}>
        {(p) => (
          <select {...p} value={value.source_locale} onChange={(e) => set({ source_locale: e.target.value })}>
            {LOCALES.map((l) => (
              <option key={l} value={l}>
                {LOCALE_LABEL[l] ?? l}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field help={FIELD_HELP.baseLocale}>
        {(p) => (
          <select
            {...p}
            value={value.base_locale}
            onChange={(e) => set({ base_locale: e.target.value, target_locales: value.target_locales.filter((t) => t !== e.target.value) })}
          >
            {LOCALES.map((l) => (
              <option key={l} value={l}>
                {LOCALE_LABEL[l] ?? l}
              </option>
            ))}
          </select>
        )}
      </Field>
      <fieldset className="choice-group span-2">
        <legend>{FIELD_HELP.targetLocales.label}</legend>
        {LOCALES.filter((l) => l !== value.base_locale).map((l) => (
          <label key={l} className="choice">
            <input
              type="checkbox"
              checked={value.target_locales.includes(l)}
              onChange={(e) => set({ target_locales: e.target.checked ? [...value.target_locales, l] : value.target_locales.filter((t) => t !== l) })}
            />
            <span>{LOCALE_LABEL[l] ?? l}</span>
          </label>
        ))}
        <HelpLine help={FIELD_HELP.targetLocales} />
      </fieldset>
    </div>
  );
}

export interface ScoringDraft {
  enabled: boolean;
  threshold: number | null;
}

export function ScoringForm({ value, onChange }: { value: ScoringDraft; onChange: (v: ScoringDraft) => void }) {
  return (
    <div className="form-grid form-cols">
      <div className="field span-2">
        <label className="choice">
          <input type="checkbox" checked={value.enabled} onChange={(e) => onChange({ ...value, enabled: e.target.checked })} />
          <span>{FIELD_HELP.scoringEnabled.label}</span>
        </label>
        <HelpLine help={FIELD_HELP.scoringEnabled} />
      </div>
      <Field help={FIELD_HELP.scoringThreshold}>
        {(p) => (
          <input
            {...p}
            type="number"
            min={0}
            max={100}
            inputMode="numeric"
            value={value.threshold ?? ""}
            onChange={(e) => onChange({ ...value, threshold: e.target.value === "" ? null : Math.max(0, Math.min(100, Number(e.target.value))) })}
          />
        )}
      </Field>
    </div>
  );
}

export interface ProductDraft {
  key: string;
  name: string;
  category: string;
}

export function ProductEditor({ value, onChange }: { value: ProductDraft[]; onChange: (v: ProductDraft[]) => void }) {
  const update = (i: number, patch: Partial<ProductDraft>) => onChange(value.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const nextKey = () => {
    let n = value.length + 1;
    while (value.some((p) => p.key === `p${n}`)) n++;
    return `p${n}`;
  };
  return (
    <div className="stack">
      {value.length === 0 && <p className="empty">제품이 없는 메일(혜택·공지만)이라면 비워 둘 수 있습니다.</p>}
      {value.map((p, i) => (
        <div key={i} className="row-editor">
          <Field help={FIELD_HELP.productName} required>
            {(f) => <input {...f} maxLength={100} value={p.name} onChange={(e) => update(i, { name: e.target.value })} />}
          </Field>
          <Field help={FIELD_HELP.productCategory}>
            {(f) => (
              <select {...f} value={p.category} onChange={(e) => update(i, { category: e.target.value })}>
                {PRODUCT_CATEGORIES.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field help={FIELD_HELP.productKey}>
            {(f) => <input {...f} value={p.key} pattern="[a-z0-9_]{1,32}" onChange={(e) => update(i, { key: e.target.value.toLowerCase() })} />}
          </Field>
          <button type="button" className="btn-text btn-danger" onClick={() => onChange(value.filter((_, j) => j !== i))}>
            제품 삭제
          </button>
        </div>
      ))}
      <button type="button" className="btn" onClick={() => onChange([...value, { key: nextKey(), name: "", category: "phone" }])}>
        제품 추가
      </button>
    </div>
  );
}

/** 생성 전 예상 호출 수와 시간(R-01). 경고만 하고 막지 않습니다. */
export function EstimatePanel({ estimate }: { estimate: CallEstimate }) {
  const label = { order: "순서", copy: "카피", image: "이미지 연출" } as const;
  return (
    <section className="estimate" aria-labelledby="estimate-title">
      <h3 id="estimate-title">예상 호출 수</h3>
      <table className="table-compact">
        <tbody>
          {estimate.stages.map((s) => (
            <tr key={s.stage}>
              <th scope="row">{label[s.stage]}</th>
              <td>{s.skipped ? "건너뜀" : `후보 ${s.candidates}개, 텍스트 호출 ${s.textCalls.min}~${s.textCalls.max}회`}</td>
            </tr>
          ))}
          <tr>
            <th scope="row">이미지</th>
            <td>
              {estimate.imageSlots === 0
                ? "이미지 슬롯 없음"
                : `슬롯 ${estimate.imageSlots}개 × 후보 3개 = 생성 ${estimate.images}회, AI 검사 ${estimate.imageChecks}회 (자동 재생성 포함 최대 ${estimate.imagesMax}회)`}
            </td>
          </tr>
          <tr>
            <th scope="row">예상 시간</th>
            <td>
              약 {estimate.minutes.min}~{estimate.minutes.max}분
            </td>
          </tr>
        </tbody>
      </table>
      {estimate.warnings.map((w) => (
        <p key={w} className="notice notice-caution">
          {w}
        </p>
      ))}
    </section>
  );
}
