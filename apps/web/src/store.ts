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
  guideCollapsed: (stage: string) => read(`${KEYS.guide}.${stage}`) === "1",
  setGuideCollapsed: (stage: string, v: boolean) => write(`${KEYS.guide}.${stage}`, v ? "1" : null),
  /** 로그아웃: 기억한 프로젝트와 검수자 이름을 지웁니다(F-03). */
  clearOnLogout: () => {
    write(KEYS.lastProject, null);
    write(KEYS.reviewer, null);
  },
};
