import { useEffect, useRef } from "react";
import { useAfterHide } from "@/hooks/useAfterHide";
import {
  registerRestorableCoordinatorSheet,
  setCoordinatorSheetVisible,
} from "@/lib/sheet-coordinator";

/**
 * Track and restore an overlay without requiring a navigation object.
 * Use this in shared components that may render in tests without expo-router.
 */
export function useTrackedRestorableOverlay(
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
    return registerRestorableCoordinatorSheet({
      id,
      isOpen: () => isOpenRef.current,
      hide: () => hideRef.current(),
      restore: () => restoreRef.current(),
    });
  }, [id]);
}
