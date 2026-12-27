import { useCallback, useRef, useState } from "react";

const PARENT_HIDE_FALLBACK_MS = 500;

/**
 * Hide the parent sheet first, then open the child. Reopen the parent only after the child has hidden.
 * Parent form state stays mounted (`parentSuppressed` only hides the modal).
 */
export function useSheetSequence() {
  const [parentSuppressed, setParentSuppressed] = useState(false);
  const pendingChildRef = useRef<(() => void) | null>(null);
  const reopenParentRef = useRef(false);
  const fallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearFallback = useCallback(() => {
    if (fallbackRef.current) {
      clearTimeout(fallbackRef.current);
      fallbackRef.current = null;
    }
  }, []);

  const onParentHidden = useCallback(() => {
    clearFallback();
    if (pendingChildRef.current) {
      const fn = pendingChildRef.current;
      pendingChildRef.current = null;
      fn();
    }
  }, [clearFallback]);

  const onChildHidden = useCallback(() => {
    if (reopenParentRef.current) {
      reopenParentRef.current = false;
      setParentSuppressed(false);
    }
  }, []);

  const openChildAfterParentHidden = useCallback(
    (openChild: () => void) => {
      pendingChildRef.current = openChild;
      setParentSuppressed(true);
      clearFallback();
      fallbackRef.current = setTimeout(() => {
        fallbackRef.current = null;
        if (pendingChildRef.current) {
          const fn = pendingChildRef.current;
          pendingChildRef.current = null;
          fn();
        }
      }, PARENT_HIDE_FALLBACK_MS);
    },
    [clearFallback],
  );

  const closeChildThenReopenParent = useCallback(() => {
    reopenParentRef.current = true;
  }, []);

  const reset = useCallback(() => {
    pendingChildRef.current = null;
    reopenParentRef.current = false;
    clearFallback();
    setParentSuppressed(false);
  }, [clearFallback]);

  return {
    parentSuppressed,
    onParentHidden,
    onChildHidden,
    openChildAfterParentHidden,
    closeChildThenReopenParent,
    reset,
  };
}