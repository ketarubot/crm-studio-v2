import { createContext, useContext, useState, type ReactNode } from "react";

/** 헤더의 저장 상태 표시용: 저장하지 않은 편집이 있는지 */
const Ctx = createContext<{ dirty: boolean; setDirty: (v: boolean) => void }>({ dirty: false, setDirty: () => {} });
export const useDirty = () => useContext(Ctx);
export function DirtyProvider({ children }: { children: ReactNode }) {
  const [dirty, setDirty] = useState(false);
  return <Ctx.Provider value={{ dirty, setDirty }}>{children}</Ctx.Provider>;
}
