import { COPY_ROLES, FIELD_HELP, IMAGE_PURPOSES, LAYOUTS, POD_TYPES, type PodTemplate } from "@crm/domain";
import { Field } from "./Field";
import { emptyPod, uniqueId } from "../pod-utils";

type CopySlot = PodTemplate["copy_slots"][number];
type ImageSlot = PodTemplate["image_slots"][number];


function allSlotIds(pod: PodTemplate): string[] {
  return [
    ...pod.image_slots.map((s) => s.id),
    ...pod.copy_slots.map((s) => s.id),
    ...(pod.repeat ? [...pod.repeat.item.image_slots.map((s) => s.id), ...pod.repeat.item.copy_slots.map((s) => s.id)] : []),
  ];
}

function ImageSlots({ slots, onChange, taken }: { slots: ImageSlot[]; onChange: (s: ImageSlot[]) => void; taken: string[] }) {
  return (
    <div className="slot-list">
      {slots.map((s, i) => (
        <div key={s.id} className="slot-row">
          <Field help={FIELD_HELP.imagePurpose}>
            {(p) => (
              <select {...p} value={s.purpose} onChange={(e) => onChange(slots.map((x, j) => (j === i ? { ...x, purpose: e.target.value as ImageSlot["purpose"] } : x)))}>
                {IMAGE_PURPOSES.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field help={FIELD_HELP.imageAspect}>
            {(p) => <input {...p} value={s.aspect_ratio} onChange={(e) => onChange(slots.map((x, j) => (j === i ? { ...x, aspect_ratio: e.target.value } : x)))} />}
          </Field>
          <button type="button" className="btn-text btn-danger" onClick={() => onChange(slots.filter((_, j) => j !== i))}>
            이미지 슬롯 삭제
          </button>
        </div>
      ))}
      <button type="button" className="btn btn-small" onClick={() => onChange([...slots, { id: uniqueId("img", taken), aspect_ratio: "4:3", purpose: "product" }])}>
        이미지 슬롯 추가
      </button>
    </div>
  );
}

function CopySlots({
  slots,
  onChange,
  taken,
  withSource = true,
}: {
  slots: CopySlot[];
  onChange: (s: CopySlot[]) => void;
  taken: string[];
  withSource?: boolean;
}) {
  const update = (i: number, patch: Partial<CopySlot>) => onChange(slots.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="slot-list">
      {slots.map((s, i) => (
        <div key={s.id} className={withSource ? "slot-row slot-row-copy" : "slot-row"}>
          <Field help={{ label: "역할", help: s.role === "spec" || s.role === "legal" ? "원문을 그대로 쓰고 AI가 다시 쓰지 않습니다." : "AI가 이 역할에 맞게 표현을 바꿉니다." }}>
            {(p) => (
              <select {...p} value={s.role} onChange={(e) => update(i, { role: e.target.value as CopySlot["role"] })}>
                {COPY_ROLES.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {withSource && (
            <Field help={FIELD_HELP.copySource}>
              {(p) => <textarea {...p} rows={2} maxLength={4000} value={s.source_text} onChange={(e) => update(i, { source_text: e.target.value })} />}
            </Field>
          )}
          <Field help={FIELD_HELP.copyMaxLength}>
            {(p) => (
              <input
                {...p}
                type="number"
                min={1}
                inputMode="numeric"
                value={s.max_length ?? ""}
                onChange={(e) => update(i, { max_length: e.target.value === "" ? undefined : Math.max(1, Number(e.target.value)) })}
              />
            )}
          </Field>
          <button type="button" className="btn-text btn-danger" onClick={() => onChange(slots.filter((_, j) => j !== i))}>
            카피 슬롯 삭제
          </button>
        </div>
      ))}
      <button type="button" className="btn btn-small" onClick={() => onChange([...slots, { id: uniqueId("body", taken), role: "body", source_text: "" }])}>
        카피 슬롯 추가
      </button>
    </div>
  );
}

function RepeatEditor({ pod, onChange }: { pod: PodTemplate; onChange: (p: PodTemplate) => void }) {
  const r = pod.repeat!;
  const taken = allSlotIds(pod);
  const setRepeat = (patch: Partial<NonNullable<PodTemplate["repeat"]>>) => onChange({ ...pod, repeat: { ...r, ...patch } });
  const sources = r.item_sources ?? [];
  return (
    <div className="repeat">
      <Field help={FIELD_HELP.repeatCount}>
        {(p) => <input {...p} type="number" min={1} max={50} value={r.count} onChange={(e) => setRepeat({ count: Math.max(1, Math.min(50, Number(e.target.value) || 1)) })} />}
      </Field>
      <h5>카드 하나의 이미지 슬롯</h5>
      <ImageSlots slots={r.item.image_slots} taken={taken} onChange={(s) => setRepeat({ item: { ...r.item, image_slots: s } })} />
      <h5>카드 하나의 카피 슬롯</h5>
      <CopySlots slots={r.item.copy_slots} taken={taken} withSource={false} onChange={(s) => setRepeat({ item: { ...r.item, copy_slots: s } })} />
      {r.item.copy_slots.length > 0 && (
        <>
          <h5>카드별 원문</h5>
          <ol className="card-sources">
            {Array.from({ length: r.count }, (_, i) => (
              <li key={i}>
                <span className="card-sources-num">카드 {i + 1}</span>
                {r.item.copy_slots.map((s) => (
                  <Field key={s.id} help={{ label: COPY_ROLES.find((c) => c.key === s.role)?.label ?? s.role, placeholder: FIELD_HELP.copySource.placeholder, help: "" }}>
                    {(p) => (
                      <input
                        {...p}
                        maxLength={4000}
                        value={sources[i]?.[s.id] ?? ""}
                        onChange={(e) => {
                          const next = Array.from({ length: r.count }, (_, k) => ({ ...(sources[k] ?? {}) }));
                          next[i]![s.id] = e.target.value;
                          setRepeat({ item_sources: next });
                        }}
                      />
                    )}
                  </Field>
                ))}
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}

/** POD 구조 편집(R-01). 슬롯 id는 자동으로 붙이고, 반복 카드는 카드 하나의 구조 + 개수로 표현합니다. */
export function PodEditor({ pods, products, onChange }: { pods: PodTemplate[]; products: { key: string; name: string }[]; onChange: (p: PodTemplate[]) => void }) {
  const update = (i: number, p: PodTemplate) => onChange(pods.map((x, j) => (j === i ? p : x)));
  const move = (i: number, d: -1 | 1) => {
    const next = [...pods];
    const [x] = next.splice(i, 1);
    next.splice(i + d, 0, x!);
    onChange(next);
  };
  return (
    <div className="pod-list">
      {pods.map((pod, i) => {
        const taken = allSlotIds(pod);
        const noSlots = taken.length === 0;
        return (
          <section key={pod.id} className="pod" aria-labelledby={`${pod.id}-title`}>
            <header className="pod-head">
              <h4 id={`${pod.id}-title`}>
                <span className="pod-pos">{i + 1}</span>
                {pod.label || "이름 없는 POD"}
              </h4>
              <div className="pod-tools">
                <button type="button" className="btn-text" disabled={i === 0} onClick={() => move(i, -1)}>
                  위로
                </button>
                <button type="button" className="btn-text" disabled={i === pods.length - 1} onClick={() => move(i, 1)}>
                  아래로
                </button>
                <button type="button" className="btn-text btn-danger" disabled={pods.length === 1} onClick={() => onChange(pods.filter((_, j) => j !== i))}>
                  POD 삭제
                </button>
              </div>
            </header>
            <div className="form-grid form-cols">
              <Field help={FIELD_HELP.podLabel} required>
                {(p) => <input {...p} maxLength={80} value={pod.label} onChange={(e) => update(i, { ...pod, label: e.target.value })} />}
              </Field>
              <Field help={FIELD_HELP.podType}>
                {(p) => (
                  <select {...p} value={pod.type} onChange={(e) => update(i, { ...pod, type: e.target.value as PodTemplate["type"] })}>
                    {POD_TYPES.map((t) => (
                      <option key={t.key} value={t.key}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field help={FIELD_HELP.podRoleTags}>
                {(p) => (
                  <input
                    {...p}
                    defaultValue={pod.role_tags.join(", ")}
                    onBlur={(e) => update(i, { ...pod, role_tags: e.target.value.split(",").map((t) => t.trim()).filter(Boolean).slice(0, 10) })}
                  />
                )}
              </Field>
              <Field help={{ label: "처음 배치", help: "조립을 처음 만들 때 쓰는 배치입니다. 조립에서 바꿀 수 있습니다." }}>
                {(p) => (
                  <select {...p} value={pod.layout_hint ?? ""} onChange={(e) => update(i, { ...pod, layout_hint: (e.target.value || undefined) as PodTemplate["layout_hint"] })}>
                    <option value="">정하지 않음</option>
                    {LAYOUTS.map((l) => (
                      <option key={l.key} value={l.key}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <div className="field span-2">
                <label className="choice">
                  <input type="checkbox" checked={pod.locked_position} onChange={(e) => update(i, { ...pod, locked_position: e.target.checked })} />
                  <span>{FIELD_HELP.podLocked.label}</span>
                </label>
                <p className="field-help">{FIELD_HELP.podLocked.help}</p>
              </div>
              {products.length > 0 && (
                <fieldset className="choice-group span-2">
                  <legend>{FIELD_HELP.podProducts.label}</legend>
                  {products.map((pr) => (
                    <label key={pr.key} className="choice">
                      <input
                        type="checkbox"
                        checked={pod.products.includes(pr.key)}
                        onChange={(e) => update(i, { ...pod, products: e.target.checked ? [...pod.products, pr.key] : pod.products.filter((k) => k !== pr.key) })}
                      />
                      <span>{pr.name || pr.key}</span>
                    </label>
                  ))}
                  <p className="field-help">{FIELD_HELP.podProducts.help}</p>
                </fieldset>
              )}
            </div>
            <h5>이미지 슬롯</h5>
            <ImageSlots slots={pod.image_slots} taken={taken} onChange={(s) => update(i, { ...pod, image_slots: s })} />
            <h5>카피 슬롯</h5>
            <CopySlots slots={pod.copy_slots} taken={taken} onChange={(s) => update(i, { ...pod, copy_slots: s })} />
            <div className="field">
              <label className="choice">
                <input
                  type="checkbox"
                  checked={!!pod.repeat}
                  onChange={(e) => {
                    if (!e.target.checked) {
                      const { repeat: _omit, ...rest } = pod;
                      update(i, rest as PodTemplate);
                    } else update(i, { ...pod, repeat: { count: 3, item: { image_slots: [], copy_slots: [{ id: uniqueId("title", taken), role: "headline", source_text: "" }] } } });
                  }}
                />
                <span>반복 카드</span>
              </label>
              <p className="field-help">같은 구조의 카드가 여러 개면 POD를 나누지 말고 카드 하나의 구조와 개수로 표현합니다.</p>
            </div>
            {pod.repeat && <RepeatEditor pod={pod} onChange={(p) => update(i, p)} />}
            {noSlots && <p className="notice notice-error">슬롯이 하나도 없는 POD는 저장할 수 없습니다.</p>}
          </section>
        );
      })}
      <button type="button" className="btn" onClick={() => onChange([...pods, emptyPod(pods)])}>
        POD 추가
      </button>
    </div>
  );
}
