import { useBlocker } from "@tanstack/react-router";
import { useDirty } from "../dirty";
import { Confirm } from "./Confirm";

/** 저장하지 않은 편집이 있을 때 다른 화면으로 가거나 탭을 닫으면 먼저 묻습니다. */
export function UnsavedGuard() {
  const { isDirty, setDirty } = useDirty();
  const blocker = useBlocker({ shouldBlockFn: () => isDirty(), enableBeforeUnload: () => isDirty(), withResolver: true });
  return (
    <Confirm
      open={blocker.status === "blocked"}
      title="저장하지 않은 변경이 있습니다"
      confirmLabel="저장하지 않고 나가기"
      cancelLabel="계속 편집"
      onCancel={() => blocker.reset?.()}
      onConfirm={() => {
        setDirty(false);
        blocker.proceed?.();
      }}
    >
      <p>이 화면을 떠나면 저장하지 않은 입력이 사라집니다.</p>
    </Confirm>
  );
}
