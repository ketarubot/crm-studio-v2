import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";

/**
 * 저장하지 않은 편집이 있는지. 헤더 표시와 이탈 경고(useBlocker·beforeunload)가 함께 씁니다.
 * 저장 직후 바로 이동하는 흐름에서도 경고가 뜨지 않도록, 판정은 즉시 바뀌는 ref(isDirty)로 합니다.
 */
const Ctx = createContext<{ dirty: boolean; setDirty: (v: boolean) => void; isDirty: () => boolean }>({ dirty: false, setDirty: () => {}, isDirty: () => false });
export const useDirty = () => useContext(Ctx);
export function DirtyProvider({ children }: { children: ReactNode }) {
  const [dirty, setState] = useState(false);
  const ref = useRef(false);
  const setDirty = useCallback((v: boolean) => {
    ref.current = v;
    setState(v);
  }, []);
  const isDirty = useCallback(() => ref.current, []);
  return <Ctx.Provider value={{ dirty, setDirty, isDirty }}>{children}</Ctx.Provider>;
}
