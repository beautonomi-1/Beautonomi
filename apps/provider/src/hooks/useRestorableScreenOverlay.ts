import { useCallback, useEffect, useRef } from "react";
import { useFocusEffect } from "expo-router";
import { useAfterHide } from "@/hooks/useAfterHide";
import {
  registerRestorableCoordinatorSheet,
  restorePendingCoordinatorSheets,
  setCoordinatorSheetVisible,
} from "@/lib/sheet-coordinator";

/** Track a screen overlay with the sheet coordinator and restore it after global navigation. */
export function useRestorableScreenOverlay(
  id: string,
  isOpen: boolean,
  hide: () => void,
  restore: () => void,
): void {
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const hideRef = useRef(hide);
  hideRef.current = hide;
  const restoreRef = useRef(restore);
  restoreRef.current = restore;

  useEffect(() => {
    if (isOpen) setCoordinatorSheetVisible(id, true);
  }, [id, isOpen]);
  useAfterHide(isOpen, () => {
    setCoordinatorSheetVisible(id, false);
  });
  useEffect(() => {
    return () => setCoordinatorSheetVisible(id, false);
  }, [id]);
  useEffect(() => {
    const unregister = registerRestorableCoordinatorSheet({
      id,
      isOpen: () => isOpenRef.current,
      hide: () => hideRef.current(),
      restore: () => restoreRef.current(),
    });
    restorePendingCoordinatorSheets([id]);
    return unregister;
  }, [id]);
  useFocusEffect(
    useCallback(() => {
      restorePendingCoordinatorSheets([id]);
    }, [id]),
  );
}
