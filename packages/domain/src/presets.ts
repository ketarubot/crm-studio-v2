/**
 * 프리셋(R-05). 프리셋은 POD id와 묶지 않고 type·role_tags로만 가리킵니다(R-01).
 * 제품 사실·수치는 모두 과제용 가상 예제입니다.
 */
import type { PodTemplate } from "./pods.js";

export type PersonaKey = "gaming" | "fashion" | "work" | "custom";

export interface PersonaPreset {
  key: Exclude<PersonaKey, "custom">;
  label: string;
  description: string;
  keywords: string;
  /** 순서 힌트(F-07): 앞쪽·뒤쪽으로 보낼 POD를 type·role_tags로 지정 */
  orderHint: { front: { types: string[]; roleTags: string[] }; back: { types: string[]; roleTags: string[] }; note: string };
}

export const PERSONA_PRESETS: PersonaPreset[] = [
  {
    key: "gaming",
    label: "게임·영상·소셜",
    description: "모바일 게임과 영상 시청, SNS 공유를 즐기는 20~30대. 큰 화면과 부드러운 화면 전환, 배터리 지속 시간에 관심이 많습니다.",
    keywords: "큰 화면, 몰입감, 120Hz, 배터리",
    orderHint: { front: { types: ["hero"], roleTags: ["사용 장면"] }, back: { types: ["legal"], roleTags: ["혜택"] }, note: "사용 장면 POD를 앞쪽으로" },
  },
  {
    key: "fashion",
    label: "쇼핑·패션",
    description: "디자인과 색상을 중요하게 보고, 카메라로 일상을 기록해 공유하는 사용자. 한정 색상과 액세서리에 관심이 많습니다.",
    keywords: "디자인, 색상, 카메라, 액세서리",
    orderHint: { front: { types: ["hero", "product_single"], roleTags: ["디자인"] }, back: { types: ["legal"], roleTags: ["스펙"] }, note: "디자인 태그 POD를 앞쪽으로" },
  },
  {
    key: "work",
    label: "비즈니스·생산성",
    description: "이동 중에도 문서 작업과 화상 회의를 하는 직장인. 멀티태스킹, 펜 입력, 보안과 혜택 조건을 꼼꼼히 봅니다.",
    keywords: "멀티태스킹, 생산성, 보안, 혜택 조건",
    orderHint: { front: { types: ["benefit_cards"], roleTags: ["혜택"] }, back: { types: ["legal"], roleTags: [] }, note: "혜택 태그 POD를 앞쪽으로" },
  },
];

export const PRODUCT_CATEGORIES = [
  { key: "foldable_phone", label: "폴더블폰" },
  { key: "phone", label: "스마트폰" },
  { key: "tablet", label: "태블릿" },
  { key: "watch", label: "워치" },
  { key: "earbuds", label: "이어버드" },
  { key: "laptop", label: "노트북" },
  { key: "display", label: "디스플레이" },
  { key: "appliance", label: "가전" },
  { key: "other", label: "기타" },
] as const;

export const POD_TYPES = [
  { key: "hero", label: "히어로" },
  { key: "product_single", label: "제품 1개" },
  { key: "product_grid", label: "제품 여러 개" },
  { key: "benefit_cards", label: "혜택 카드" },
  { key: "text", label: "텍스트" },
  { key: "legal", label: "고지" },
  { key: "custom", label: "직접 정의" },
] as const;

export const COPY_ROLES = [
  { key: "eyebrow", label: "머리말" },
  { key: "headline", label: "헤드라인" },
  { key: "body", label: "본문" },
  { key: "cta", label: "버튼 문구" },
  { key: "price", label: "가격" },
  { key: "spec", label: "스펙(원문 그대로)" },
  { key: "legal", label: "고지(원문 그대로)" },
] as const;

export const IMAGE_PURPOSES = [
  { key: "product", label: "제품" },
  { key: "scene", label: "사용 장면" },
  { key: "graphic", label: "그래픽(제품 없음)" },
] as const;

export const LAYOUTS = [
  { key: "text_top", label: "텍스트 위" },
  { key: "image_top", label: "이미지 위" },
  { key: "image_left", label: "이미지 왼쪽" },
  { key: "image_right", label: "이미지 오른쪽" },
  { key: "cards_2", label: "2열 카드" },
  { key: "cards_3", label: "3열 카드" },
  { key: "overlay", label: "오버레이" },
] as const;

export interface RubricCriterionPreset {
  id: string;
  name: string;
  description: string;
  weight: number;
  target: "copy" | "image" | "assembly";
  anchors: { "0": string; "50": string; "100": string };
}

export interface RubricPreset {
  key: string;
  name: string;
  scope: ("candidates" | "assembly")[];
  criteria: RubricCriterionPreset[];
}

export const RUBRIC_PRESETS: RubricPreset[] = [
  {
    key: "basic_review",
    name: "기본 검수",
    scope: ["candidates", "assembly"],
    criteria: [
      {
        id: "brand_tone",
        name: "브랜드 톤",
        description: "과장 없이 간결하고 신뢰감 있는 문체인지",
        weight: 1,
        target: "copy",
        anchors: { "0": "과장·속어가 많고 브랜드와 맞지 않음", "50": "대체로 무난하지만 어색한 표현이 있음", "100": "간결하고 신뢰감 있는 문체" },
      },
      {
        id: "readability",
        name: "가독성",
        description: "600px·375px에서 글자가 잘 읽히고 이미지와 겹치지 않는지",
        weight: 1,
        target: "assembly",
        anchors: { "0": "읽기 어렵거나 겹침이 있음", "50": "읽을 수 있지만 일부 영역이 답답함", "100": "모든 크기에서 쉽게 읽힘" },
      },
      {
        id: "product_accuracy",
        name: "제품 외형 정확도",
        description: "확정 특징과 다른 외형이 보이지 않는지",
        weight: 1,
        target: "image",
        anchors: { "0": "형태·색이 명확히 다름", "50": "작은 차이가 있음", "100": "확정 특징과 일치" },
      },
      {
        id: "persona_fit",
        name: "페르소나 적합도",
        description: "선택한 페르소나의 관심사에 맞는 순서·표현인지",
        weight: 1,
        target: "copy",
        anchors: { "0": "페르소나와 무관함", "50": "일부만 맞음", "100": "관심사에 정확히 맞음" },
      },
    ],
  },
];

const copy = (id: string, role: string, source_text: string) => ({ id, role, source_text }) as PodTemplate["copy_slots"][number];
const image = (id: string, purpose: "product" | "scene" | "graphic", aspect_ratio = "4:3") => ({ id, purpose, aspect_ratio }) as PodTemplate["image_slots"][number];

/** "예제로 시작"(R-05) 한 번에 채워지는 프로젝트. 제품 사진은 사용자가 올립니다. */
export const EXAMPLE_PROJECT = {
  settings: { source_locale: "ko-KR", base_locale: "ko-KR", target_locales: [] as string[] },
  rubricPresetKey: "basic_review",
  brief: { persona: "gaming" as const, intensity: "medium" as const, goal: "제품 구매" as const },
  products: [{ key: "fold8", name: "갤럭시 Z 폴드8", category: "foldable_phone" as const }],
  pods: [
    {
      id: "pod_hero",
      label: "사전 구매 히어로",
      type: "hero",
      role_tags: ["사용 장면"],
      locked_position: false,
      email_unsupported: false,
      products: ["fold8"],
      layout_hint: "image_top",
      image_slots: [image("main", "product")],
      copy_slots: [
        copy("eyebrow", "eyebrow", "갤럭시 Z 폴드8 사전 구매"),
        copy("headline", "headline", "펼치는 순간, 더 큰 화면"),
        copy("body", "body", "사전 구매 기간에만 받을 수 있는 혜택을 확인하세요."),
        copy("cta", "cta", "혜택 보기"),
      ],
    },
    {
      id: "pod_benefits",
      label: "사전 구매 혜택",
      type: "benefit_cards",
      role_tags: ["혜택"],
      locked_position: false,
      email_unsupported: false,
      products: [],
      layout_hint: "cards_3",
      image_slots: [],
      copy_slots: [],
      repeat: {
        count: 3,
        item: { image_slots: [], copy_slots: [copy("title", "headline", "혜택"), copy("detail", "body", "혜택 설명")] },
        item_sources: [
          { title: "최대 10% 결제일 할인", detail: "제휴 카드 결제 시 (11/1~11/30)" },
          { title: "저장 용량 무료 업그레이드", detail: "256GB 가격으로 512GB" },
          { title: "정품 케이스 증정", detail: "사전 구매 고객 전원" },
        ],
      },
    },
    {
      id: "pod_camera",
      label: "카메라",
      type: "product_single",
      role_tags: ["스펙"],
      locked_position: false,
      email_unsupported: false,
      products: ["fold8"],
      layout_hint: "image_left",
      image_slots: [image("main", "scene")],
      copy_slots: [
        copy("headline", "headline", "밤에도 선명한 2억 화소"),
        copy("body", "body", "어두운 곳에서도 디테일을 살려 담습니다."),
        copy("spec", "spec", "후면 200MP 광각 카메라"),
      ],
    },
    {
      id: "pod_cover",
      label: "커버 화면",
      type: "product_single",
      role_tags: ["사용 장면"],
      locked_position: false,
      email_unsupported: false,
      products: ["fold8"],
      layout_hint: "image_right",
      image_slots: [image("main", "product", "1:1")],
      copy_slots: [copy("headline", "headline", "접어도 넉넉한 커버 화면"), copy("body", "body", "알림 확인부터 답장까지 펼치지 않고 바로.")],
    },
    {
      id: "pod_legal",
      label: "유의 사항",
      type: "legal",
      role_tags: [],
      locked_position: true,
      email_unsupported: false,
      products: [],
      layout_hint: "text_top",
      image_slots: [],
      copy_slots: [copy("legal", "legal", "본 이벤트는 당사 사정에 따라 조기 종료될 수 있습니다. 카드 할인은 카드사 정책에 따라 달라질 수 있습니다.")],
    },
  ] satisfies PodTemplate[],
};

/** 이미지 사용 장면 템플릿(F-26 카테고리 프리셋). 제품 없는 슬롯은 graphic·scene */
export const SCENE_TEMPLATES: Record<string, string[]> = {
  foldable_phone: ["main_view", "main_touch", "cover_view", "cover_selfie"],
  default: ["product_view"],
  no_product: ["graphic", "scene"],
};

export function sceneTemplatesFor(category: string | null): string[] {
  if (!category) return SCENE_TEMPLATES.no_product!;
  return SCENE_TEMPLATES[category] ?? SCENE_TEMPLATES.default!;
}
