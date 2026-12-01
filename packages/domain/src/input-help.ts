/**
 * 입력 안내(R-06). placeholder에는 실제 예시를, 형식 규칙은 입력란 아래 도움말로 항상 보여 줍니다.
 * 서버 검증 규칙과 같은 내용을 한 곳에서 관리합니다.
 */
export interface FieldHelp {
  label: string;
  placeholder?: string;
  help: string;
  /** "예시로 채우기" 버튼이 넣을 값(긴 입력란) */
  example?: string;
}

export const FIELD_HELP = {
  nickname: { label: "닉네임", placeholder: "예: 김검수_01", help: "2~20자. 글자, 숫자, 밑줄(_), 하이픈(-)만 쓸 수 있습니다. 대소문자는 구분하지 않습니다." },
  password: { label: "비밀번호", placeholder: "8자 이상", help: "8~128자." },
  passwordConfirm: { label: "비밀번호 확인", help: "위와 같은 비밀번호를 한 번 더 입력하세요." },
  identifier: { label: "닉네임 또는 이메일", placeholder: "예: 김검수_01", help: "가입한 닉네임이나 기존 이메일 아이디를 입력하세요." },
  reviewer: { label: "검수자 이름", placeholder: "예: 김검수", help: "필수, 80자 이하. 선택·승인 기록에 남습니다." },

  crawlUrl: {
    label: "수집할 페이지 주소",
    placeholder: "예: https://www.samsung.com/sec/event/galaxy-z-fold8/",
    help: "허용 도메인(기본 www.samsung.com)의 https 주소. 검색·이메일(edm)·내부 데이터 경로와 robots.txt가 막은 경로는 수집하지 않습니다. 페이지 길이에 따라 비전 모델을 섹션 6개마다 1번 부릅니다(보통 1~5번).",
  },
  productName: { label: "제품명", placeholder: "예: 갤럭시 Z 폴드8", help: "필수, 1~100자. 제품명 속 숫자(예: 폴드8의 8)는 카피 검사에서 허용됩니다." },
  productCategory: { label: "카테고리", help: "외형 특징 필드와 이미지 검사 항목을 정할 때 씁니다." },
  productKey: { label: "제품 키", placeholder: "예: fold8", help: "영문 소문자·숫자·밑줄 32자 이하. POD에 제품을 연결할 때 씁니다. 저장한 뒤에는 바꿀 수 없습니다." },

  persona: { label: "페르소나", help: "메일을 받을 사람입니다. 순서와 표현의 방향을 정합니다." },
  personaDescription: {
    label: "페르소나 설명",
    placeholder: "예: 출퇴근길에 모바일 게임을 즐기는 20대 직장인",
    help: "직접 작성할 때 필수, 1~2000자.",
    example: "출퇴근 지하철에서 모바일 게임과 짧은 영상을 즐기는 20대 후반 직장인. 큰 화면과 배터리 지속 시간을 중요하게 보고, 할인 조건은 꼼꼼히 비교합니다.",
  },
  personaKeywords: { label: "AI 키워드", placeholder: "예: 큰 화면, 배터리, 할인", help: "선택, 300자 이하. 쉼표로 구분합니다." },
  intensity: { label: "소구 강도", help: "낮음은 원래 순서에 가깝게, 높음은 페르소나 관심사 쪽으로 강하게 바꿉니다." },

  podLabel: { label: "POD 이름", placeholder: "예: 사전 구매 혜택", help: "필수, 80자 이하. 화면에서 POD를 구분하는 이름입니다." },
  podType: { label: "POD 종류", help: "제품이 없는 POD(혜택 카드, 텍스트, 고지)는 제품 레퍼런스가 필요 없습니다." },
  podRoleTags: { label: "역할 태그", placeholder: "예: 혜택, 스펙", help: "선택, 쉼표로 구분, 태그당 20자 이하. 페르소나 순서 힌트가 이 태그를 봅니다." },
  podLocked: { label: "위치 고정", help: "켜면 순서 후보에서도 이 POD는 지금 자리에 있습니다." },
  podProducts: { label: "연결 제품", help: "이 POD에 나오는 제품. 카피 사실 검사와 이미지 생성의 기준이 됩니다." },
  copySource: { label: "원문", placeholder: "예: 최대 10% 결제일 할인 (11/1~11/30)", help: "제품 사실과 수치는 원문에서만 가져옵니다. 최대 4000자." },
  copyMaxLength: { label: "최대 길이", help: "비우면 원문 길이. 한국어는 공백을 뺀 글자 수로 셉니다." },
  imageAspect: { label: "비율", placeholder: "예: 4:3", help: "가로:세로. 슬롯마다 따로 정합니다." },
  imagePurpose: { label: "용도", help: "그래픽(제품 없음)은 제품 외형 검사를 하지 않습니다." },
  repeatCount: { label: "반복 개수", placeholder: "예: 3", help: "1~50. 같은 구조의 카드를 몇 개 둘지입니다. 이미지가 있으면 카드마다 이미지를 만듭니다." },

  sourceLocale: { label: "원문 언어", help: "수집하거나 입력한 원문의 언어. 바꾸면 모든 생성 단계 결과가 이력으로 이동합니다." },
  baseLocale: { label: "베이스 언어", help: "순서·카피·조립을 진행하는 언어. 바꾸면 모든 생성 단계 결과가 이력으로 이동합니다." },
  targetLocales: { label: "대상 언어", help: "번역해서 만들 언어. 비우면 번역 단계가 없습니다. 빼면 그 언어의 번역이 이력으로 이동합니다." },
  scoringEnabled: { label: "채점 사용", help: "기본은 꺼짐. 켜면 후보·조립본에 채점 버튼이 생깁니다. 점수가 재생성을 자동으로 시작하지는 않습니다." },
  scoringThreshold: { label: "점수선", placeholder: "예: 70", help: "선택, 0~100. 이보다 낮은 조립본은 최종 승인 전 확인 대상입니다." },
} as const satisfies Record<string, FieldHelp>;

export const INPUT_MODE_NOTE = "고정되는 것: 제품 사실·필수 고지·POD 구성 / AI가 바꾸는 것: 노출 순서·카피 표현·이미지 연출";
