/** 브라우저에 기억하는 편의 값. 저장이 막혀 있어도 동작해야 합니다(F-37). */
const KEYS = { lastProject: "crm.lastProject", reviewer: "crm.reviewer", guide: "crm.guideCollapsed" } as const;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* 저장 불가 환경에서는 무시 */
  }
}

export const local = {
  lastProject: () => read(KEYS.lastProject),
  setLastProject: (id: string | null) => write(KEYS.lastProject, id),
  reviewer: () => read(KEYS.reviewer) ?? "",
  setReviewer: (name: string) => write(KEYS.reviewer, name),
  /**
   * 단계 가이드 상태: "1" 접힘, "0" 펼침, 없음 = 아직 본 적 없음.
   * 처음 방문할 때만 펼치고 곧바로 "접힘"으로 기록해, 다음 방문부터는 접혀 있습니다. 사용자가 직접 열고 닫으면 그대로 기억합니다.
   * 저장소를 못 쓰면 매번 펼친 상태입니다(동작은 유지).
   */
  guideState: (stage: string): "open" | "closed" | "first" => {
    const v = read(`${KEYS.guide}.${stage}`);
    return v === "1" ? "closed" : v === "0" ? "open" : "first";
  },
  setGuideCollapsed: (stage: string, v: boolean) => write(`${KEYS.guide}.${stage}`, v ? "1" : "0"),
  /** 로그아웃: 기억한 프로젝트와 검수자 이름을 지웁니다(F-03). */
  clearOnLogout: () => {
    write(KEYS.lastProject, null);
    write(KEYS.reviewer, null);
  },
};
