/**
 * 입력 안내(R-06). placeholder에는 실제 예시를, 형식 규칙은 입력란 아래 도움말로 항상 보여 줍니다.
 * 서버 검증 규칙과 같은 내용을 한 곳에서 관리합니다.
 */
export interface FieldHelp {
  label: string;
  placeholder?: string;
  /** 형식 규칙 한 줄(항상 보임, R-06). 숫자·범위를 먼저 씁니다. 형식 규칙이 없는 칸(선택형 등)은 비우고 more만 둡니다. */
  help: string;
  /** 이유·예외·배경 설명("자세히"를 눌러야 보임) */
  more?: string;
  /** "예시로 채우기" 버튼이 넣을 값(긴 입력란) */
  example?: string;
}

export const FIELD_HELP = {
  nickname: { label: "닉네임", placeholder: "예: 김검수_01", help: "2~20자 · 글자·숫자·_·-", more: "대소문자는 구분하지 않습니다." },
  password: { label: "비밀번호", placeholder: "8자 이상", help: "8~128자" },
  passwordConfirm: { label: "비밀번호 확인", help: "위 비밀번호를 한 번 더" },
  identifier: { label: "닉네임 또는 이메일", placeholder: "예: 김검수_01", help: "가입한 닉네임 또는 기존 이메일 아이디" },
  reviewer: { label: "검수자 이름", placeholder: "예: 김검수", help: "필수 · 80자 이하", more: "선택·승인 기록에 남습니다." },

  crawlUrl: {
    label: "수집할 페이지 주소",
    placeholder: "예: https://www.samsung.com/sec/event/galaxy-z-fold8/",
    help: "www.samsung.com의 https 주소",
    more: "검색·이메일(edm)·내부 데이터 경로와 robots.txt가 막은 경로는 수집하지 않습니다. 제품 구매 페이지는 특장점 영역만 읽습니다. 비전 모델을 섹션 8개마다 1번 부릅니다(보통 1~8번).",
  },
  productName: { label: "제품명", placeholder: "예: 갤럭시 Z 폴드8", help: "필수 · 1~100자", more: "제품명 속 숫자(예: 폴드8의 8)는 카피 검사에서 허용됩니다." },
  productCategory: { label: "카테고리", help: "", more: "외형 특징 필드와 이미지 검사 항목을 정할 때 씁니다." },
  productKey: { label: "제품 키", placeholder: "예: fold8", help: "영문 소문자·숫자·_ 32자 이하 · 저장 후 변경 불가", more: "POD에 제품을 연결할 때 씁니다." },

  persona: { label: "페르소나", help: "", more: "메일을 받을 사람입니다. 노출 순서와 카피 표현의 방향을 정합니다." },
  personaDescription: {
    label: "페르소나 설명",
    placeholder: "예: 출퇴근길에 모바일 게임을 즐기는 20대 직장인",
    help: "직접 작성 시 필수 · 1~2000자",
    example: "출퇴근 지하철에서 모바일 게임과 짧은 영상을 즐기는 20대 후반 직장인. 큰 화면과 배터리 지속 시간을 중요하게 보고, 할인 조건은 꼼꼼히 비교합니다.",
  },
  personaKeywords: { label: "AI 키워드", placeholder: "예: 큰 화면, 배터리, 할인", help: "선택 · 300자 이하 · 쉼표로 구분" },
  intensity: { label: "소구 강도", help: "", more: "낮음은 원래 순서에 가깝게, 높음은 페르소나 관심사 쪽으로 강하게 바꿉니다." },

  podLabel: { label: "POD 이름", placeholder: "예: 사전 구매 혜택", help: "필수 · 80자 이하" },
  podType: { label: "POD 종류", help: "", more: "제품이 없는 POD(혜택 카드, 텍스트, 고지)는 제품 사진이 필요 없습니다." },
  podRoleTags: { label: "역할 태그", placeholder: "예: 혜택, 스펙", help: "선택 · 쉼표로 구분 · 태그당 20자", more: "페르소나별 순서 힌트가 이 태그를 봅니다." },
  podLocked: { label: "위치 고정", help: "", more: "켜면 순서 후보에서도 이 POD는 지금 자리에 있습니다." },
  podProducts: { label: "연결 제품", help: "", more: "이 POD에 나오는 제품. 카피 사실 검사와 이미지 생성의 기준이 됩니다." },
  copySource: { label: "원문", placeholder: "예: 최대 10% 결제일 할인 (11/1~11/30)", help: "최대 4000자", more: "제품 사실과 수치는 원문에서만 가져옵니다." },
  copyMaxLength: { label: "최대 길이", help: "비우면 원문의 1.3배(최소 +4자)", more: "한국어는 공백을 뺀 글자 수로 셉니다. 원문 길이 그대로면 다르게 쓸 여지가 없어 여유를 둡니다." },
  imageAspect: { label: "비율", placeholder: "예: 4:3", help: "가로:세로" },
  imagePurpose: { label: "용도", help: "", more: "그래픽(제품 없음)은 제품 외형 검사를 하지 않습니다." },
  repeatCount: {
    label: "반복 개수",
    placeholder: "예: 3",
    help: "1~50",
    more: "같은 구조의 카드가 여러 개면 POD를 나누지 말고 카드 하나의 구조와 개수로 적습니다. 이미지가 있으면 카드마다 이미지를 만듭니다.",
  },

  sourceLocale: { label: "원문 언어", help: "", more: "수집하거나 입력한 원문의 언어입니다." },
  baseLocale: { label: "베이스 언어", help: "", more: "순서·카피·조립을 진행하는 언어입니다." },
  targetLocales: { label: "대상 언어", help: "비우면 번역 단계 없음" },
  scoringEnabled: { label: "채점 사용", help: "", more: "켜면 후보·조립본에 채점 버튼이 생깁니다. 점수가 재생성을 자동으로 시작하지는 않습니다." },
  scoringThreshold: { label: "점수선", placeholder: "예: 70", help: "선택 · 0~100", more: "이보다 낮은 조립본은 최종 승인 전에 확인해야 합니다." },
  ragMode: {
    label: "과거 승인 예시",
    help: "",
    more: "내 다른 프로젝트에서 같은 언어의 고른 후보와 반려·수정 의견을 찾아 생성 프롬프트에 붙입니다. 생성할 때 임베딩 호출이 추가되고(새 문서 64개당 1번 + 검색 1번), 과거 기록이 없으면 건너뜁니다. A/B 결과는 리포트에서 봅니다.",
  },
} as const satisfies Record<string, FieldHelp>;

export const INPUT_MODE_NOTE = "고정되는 것: 제품 사실·필수 고지·POD 구성 / AI가 바꾸는 것: 노출 순서·카피 표현·이미지 연출";
