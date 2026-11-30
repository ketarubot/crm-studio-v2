import type { CallEstimate, FlatSlot, PodTemplate, Stage } from "@crm/domain";

export interface User {
  id: string;
  nickname: string;
}

export interface StageView {
  stage: Stage;
  status: "locked" | "skipped" | "ready" | "generating" | "designed" | "failed" | "waiting_retry" | "expired" | "awaiting_selection" | "selected";
  message: string | null;
  generation: {
    id: string;
    round: number;
    status: string;
    created_at: string;
    completed_at: string | null;
    variants: VariantView[];
  } | null;
  selection: { id: string; variant_id: string; reviewer: string; note: string; auto: boolean; at: string } | null;
}

export interface VariantView {
  id: string;
  position: number;
  title: string;
  strategy: string;
  reason: string;
  payload: Record<string, unknown>;
  edited_from_id: string | null;
}

export interface RoundView {
  id: string;
  round: number;
  status: string;
  current: boolean;
  archived_at: string | null;
  archived_reason: string | null;
  created_at: string;
  completed_at: string | null;
  timing: { duration_ms?: number; calls?: number; rounds?: number } | null;
  diversity: { metric: string; threshold: number; pairs: { a: number; b: number; similarity: number }[]; max_similarity: number; passed: boolean; constraint_limited: boolean; note: string | null } | null;
  call_count: number;
  failed_call_count: number;
  used_previous_feedback: boolean;
  generation_feedback: string | null;
  auto: boolean;
  feedback_count: number;
  variants: (VariantView & { replaced_at: string | null; feedback: { id: string; verdict: string; keep: string | null; change: string | null; avoid: string | null; reviewer: string; at: string }[] })[];
}

export interface FeatureFieldView {
  id: string;
  label: string;
  value: string;
  status: "filled" | "not_visible" | "uncertain" | "empty";
  source: string;
}

export interface FeatureSetView {
  id: string;
  phase: string;
  fields: FeatureFieldView[];
  uncertainties: string;
  values_hash: string;
  references_current: boolean;
  at: string;
}

export interface ProductView {
  id: string;
  key: string;
  name: string;
  category: string;
  references: { id: string; name: string; role: "product" | "color" | "style"; quality_warnings: string[]; sha256: string }[];
  features: { draft: FeatureSetView | null; confirmed: FeatureSetView | null; draft_differs: boolean; confirm_problems: string[] };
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
  products: ProductView[];
  pod_style_references: { id: string; pod_id: string; name: string; quality_warnings: string[] }[];
  image_gate: string[];
  products_needing_features: string[];
  pod_version: number;
  pods: PodTemplate[];
  slots: FlatSlot[];
  estimate: CallEstimate;
  sources: { kind: string; url: string | null; at: string }[];
  stages: StageView[];
  post_stages: {
    assembly: { exists: boolean; policy_issues: number };
    translations: { locale: string; translated: boolean; confirmed: boolean; stale: boolean; unresolved: number }[];
    final: { approved: boolean };
  };
  rounds: { id: string; stage: string; round: number; archived_at: string }[];
  job: {
    id: string;
    kind: string;
    stage: string | null;
    status: string;
    message: string | null;
    error: string | null;
    progress: { done: number; total: number } | null;
    created_at: string;
    started_at: string | null;
    finished_at: string | null;
  } | null;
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
