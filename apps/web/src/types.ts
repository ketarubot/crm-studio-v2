import type { CallEstimate, FlatSlot, PodTemplate, Stage } from "@crm/domain";

export interface User {
  id: string;
  nickname: string;
}

export interface StageView {
  stage: Stage;
  status: "locked" | "skipped" | "ready" | "generating" | "designed" | "failed" | "waiting_retry" | "expired" | "awaiting_selection" | "selected";
  message: string | null;
  generation: { id: string; round: number; status: string; variants: { id: string; title: string }[] } | null;
  selection: { id: string; variant_id: string; reviewer: string; note: string; auto: boolean; at: string } | null;
}

export interface ProjectView {
  id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  settings: {
    source_locale: string;
    base_locale: string;
    target_locales: string[];
    scoring: { enabled: boolean; scope: string[]; rubric_id: string | null; threshold: number | null };
    image_mode: string;
    rag_mode: string;
  };
  brief: { persona: string; persona_description?: string; persona_keywords?: string; intensity: string; goal: string };
  products: { id: string; key: string; name: string; category: string }[];
  pod_version: number;
  pods: PodTemplate[];
  slots: FlatSlot[];
  estimate: CallEstimate;
  sources: { kind: string; url: string | null; at: string }[];
  stages: StageView[];
  rounds: { id: string; stage: string; round: number; archived_at: string }[];
  job: { id: string; kind: string; stage: string | null; status: string; message: string | null; error: string | null } | null;
}

export interface ProjectListItem {
  id: string;
  product_names: string[];
  persona: string | null;
  created_at: string;
  updated_at: string;
  stage: string;
  status: string;
}
