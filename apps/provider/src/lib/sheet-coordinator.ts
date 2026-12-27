/**
 * Tracks open BottomSheets/modals and sequences global UI (alerts, navigation, security)
 * so iOS never stacks presentations while another modal is dismissing.
 */

const HIDE_FALLBACK_MS = 900;
const HOLD_FALLBACK_MS = 300_000;

type RestorableHandle = {
  id: string;
  isOpen: () => boolean;
  hide: () => void;
  restore: () => void;
};

const openSheetIds = new Set<string>();
const hiddenWaiters = new Map<string, Set<() => void>>();
const pendingWhenClosed: Array<() => void> = [];
const restorable = new Map<string, RestorableHandle>();
const pendingRestore = new Set<string>();
const holdSheetIds = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
}

function flushPendingWhenClosed(): void {
  if (openSheetIds.size > 0) return;
  const batch = pendingWhenClosed.splice(0);
  for (const fn of batch) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

export function hasOpenCoordinatorSheets(): boolean {
  return openSheetIds.size > 0;
}

export function hasOpenCoordinatorSheetsExcept(exceptId: string): boolean {
  for (const id of openSheetIds) {
    if (id !== exceptId) return true;
  }
  return false;
}

export function subscribeCoordinatorSheets(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Called from BottomSheet when `coordinatorId` is set. Stay open until the hide animation finishes. */
export function setCoordinatorSheetVisible(id: string | undefined, visible: boolean): void {
  if (!id) return;
  if (visible) {
    openSheetIds.add(id);
    notify();
    return;
  }
  if (!openSheetIds.has(id)) return;
  openSheetIds.delete(id);
  const waiters = hiddenWaiters.get(id);
  if (waiters) {
    hiddenWaiters.delete(id);
    for (const w of waiters) w();
  }
  flushPendingWhenClosed();
  notify();
}

/** Queue work until no coordinator-tracked sheets are open. */
export function runWhenCoordinatorSheetsClosed(run: () => void): void {
  if (!hasOpenCoordinatorSheets()) {
    run();
    return;
  }
  pendingWhenClosed.push(run);
}

export function waitForCoordinatorSheetHidden(
  id: string,
  fallbackMs: number = HIDE_FALLBACK_MS,
): Promise<void> {
  if (!openSheetIds.has(id)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const set = hiddenWaiters.get(id) ?? new Set();
    set.add(done);
    hiddenWaiters.set(id, set);
    const timer = setTimeout(done, fallbackMs);
  });
}

function hasOpenHoldSheets(): boolean {
  for (const id of holdSheetIds) {
    if (openSheetIds.has(id)) return true;
  }
  return false;
}

/** Keep global navigation waiting while a hold sheet (security, payment) stays open. */
export function setCoordinatorSheetHold(id: string, hold: boolean): void {
  if (hold) holdSheetIds.add(id);
  else holdSheetIds.delete(id);
}

export function waitForAllCoordinatorSheetsHidden(
  fallbackMs: number = HIDE_FALLBACK_MS,
): Promise<void> {
  if (!hasOpenCoordinatorSheets()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timeout = hasOpenHoldSheets() ? Math.max(fallbackMs, HOLD_FALLBACK_MS) : fallbackMs;
    const timer = setTimeout(done, timeout);
    runWhenCoordinatorSheetsClosed(done);
  });
}

function anyTrackedRestorableIsClosing(): boolean {
  for (const [id, handle] of restorable) {
    if (openSheetIds.has(id) && !handle.isOpen()) return true;
  }
  return false;
}

/**
 * Waits only for sheets that are already dismissing. Sheets that are staying open are ignored.
 * Child sheets often track a different id from the parent restorable overlay, so a tracked
 * sheet with no local handle is treated as closing while a parent overlay is dismissing.
 */
export async function waitForClosingCoordinatorSheets(): Promise<void> {
  const parentClosing = anyTrackedRestorableIsClosing();
  const closing = [...openSheetIds].filter((id) => {
    const handle = restorable.get(id);
    if (handle) return !handle.isOpen();
    return parentClosing;
  });
  await Promise.all(closing.map((id) => waitForCoordinatorSheetHidden(id)));
}

export function registerRestorableCoordinatorSheet(handle: RestorableHandle): () => void {
  restorable.set(handle.id, handle);
  return () => {
    if (restorable.get(handle.id) === handle) restorable.delete(handle.id);
  };
}

export function restorePendingCoordinatorSheets(ids?: string[]): void {
  const wanted = ids ? new Set(ids) : null;
  for (const id of [...pendingRestore]) {
    if (wanted && !wanted.has(id)) continue;
    const handle = restorable.get(id);
    if (!handle) continue;
    handle.restore();
    pendingRestore.delete(id);
  }
}

export function cancelPendingCoordinatorRestore(...ids: string[]): void {
  if (ids.length === 0) {
    pendingRestore.clear();
    return;
  }
  for (const id of ids) pendingRestore.delete(id);
}

/** Test-only: clears coordinator bookkeeping between cases. */
export function resetSheetCoordinatorForTests(): void {
  openSheetIds.clear();
  hiddenWaiters.clear();
  pendingWhenClosed.length = 0;
  restorable.clear();
  pendingRestore.clear();
  holdSheetIds.clear();
}

/**
 * Hides opt-in restorable sheets, waits for tracked sheets to close, then runs `action`.
 */
export async function withCoordinatorSheetsHiddenForGlobalOverlay(
  action: () => void | Promise<void>,
): Promise<string[]> {
  const hidden: string[] = [];
  for (const [id, handle] of restorable) {
    if (handle.isOpen()) {
      pendingRestore.add(id);
      hidden.push(id);
      handle.hide();
    }
  }
  await waitForAllCoordinatorSheetsHidden();
  await action();
  return hidden;
}