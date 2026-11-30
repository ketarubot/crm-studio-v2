import type { PodTemplate } from "@crm/domain";

export function uniqueId(base: string, taken: string[]): string {
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base}${n}`)) n++;
  return `${base}${n}`;
}

export function emptyPod(existing: PodTemplate[]): PodTemplate {
  let n = existing.length + 1;
  while (existing.some((p) => p.id === `pod_${n}`)) n++;
  return {
    id: `pod_${n}`,
    label: "",
    type: "text",
    role_tags: [],
    locked_position: false,
    email_unsupported: false,
    products: [],
    image_slots: [],
    copy_slots: [{ id: "headline", role: "headline", source_text: "" }],
  };
}

