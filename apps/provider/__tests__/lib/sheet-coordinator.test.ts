import {
  hasOpenCoordinatorSheets,
  registerRestorableCoordinatorSheet,
  resetSheetCoordinatorForTests,
  cancelPendingCoordinatorRestore,
  restorePendingCoordinatorSheets,
  runWhenCoordinatorSheetsClosed,
  setCoordinatorSheetHold,
  setCoordinatorSheetVisible,
  waitForAllCoordinatorSheetsHidden,
  waitForClosingCoordinatorSheets,
  waitForCoordinatorSheetHidden,
  withCoordinatorSheetsHiddenForGlobalOverlay,
} from "@/lib/sheet-coordinator";

describe("sheet-coordinator", () => {
  beforeEach(() => {
    resetSheetCoordinatorForTests();
  });

  it("tracks open sheets", () => {
    expect(hasOpenCoordinatorSheets()).toBe(false);
    setCoordinatorSheetVisible("a", true);
    expect(hasOpenCoordinatorSheets()).toBe(true);
    setCoordinatorSheetVisible("a", false);
    expect(hasOpenCoordinatorSheets()).toBe(false);
  });

  it("defers work until sheets close", () => {
    setCoordinatorSheetVisible("sheet-1", true);
    const fn = jest.fn();
    runWhenCoordinatorSheetsClosed(fn);
    expect(fn).not.toHaveBeenCalled();
    setCoordinatorSheetVisible("sheet-1", false);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("resolves waitForCoordinatorSheetHidden when sheet closes", async () => {
    jest.useFakeTimers();
    setCoordinatorSheetVisible("x", true);
    const p = waitForCoordinatorSheetHidden("x", 500);
    setCoordinatorSheetVisible("x", false);
    await p;
    jest.useRealTimers();
  });

  it("keeps pending restore if the restorable sheet re-registers after hide", async () => {
    let open = true;
    const restore = jest.fn(() => {
      open = true;
    });
    const unregister = registerRestorableCoordinatorSheet({
      id: "group-booking-create",
      isOpen: () => open,
      hide: () => {
        open = false;
        setCoordinatorSheetVisible("group-booking-create", false);
      },
      restore,
    });
    setCoordinatorSheetVisible("group-booking-create", true);
    await withCoordinatorSheetsHiddenForGlobalOverlay(() => {});
    unregister();
    registerRestorableCoordinatorSheet({
      id: "group-booking-create",
      isOpen: () => open,
      hide: () => {},
      restore,
    });
    restorePendingCoordinatorSheets();
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("does not drop pending restore if the sheet is not registered yet", async () => {
    let open = true;
    const restore = jest.fn(() => {
      open = true;
    });
    const unregister = registerRestorableCoordinatorSheet({
      id: "group-booking-create",
      isOpen: () => open,
      hide: () => {
        open = false;
        setCoordinatorSheetVisible("group-booking-create", false);
      },
      restore,
    });
    setCoordinatorSheetVisible("group-booking-create", true);
    await withCoordinatorSheetsHiddenForGlobalOverlay(() => {});
    unregister();
    restorePendingCoordinatorSheets();
    expect(restore).not.toHaveBeenCalled();
    registerRestorableCoordinatorSheet({
      id: "group-booking-create",
      isOpen: () => open,
      hide: () => {},
      restore,
    });
    restorePendingCoordinatorSheets();
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("can cancel a pending restore so a later focus does not reopen the sheet", async () => {
    let open = true;
    const restore = jest.fn(() => {
      open = true;
    });
    registerRestorableCoordinatorSheet({
      id: "group-booking-create",
      isOpen: () => open,
      hide: () => {
        open = false;
        setCoordinatorSheetVisible("group-booking-create", false);
      },
      restore,
    });
    setCoordinatorSheetVisible("group-booking-create", true);
    await withCoordinatorSheetsHiddenForGlobalOverlay(() => {});
    cancelPendingCoordinatorRestore("group-booking-create");
    restorePendingCoordinatorSheets();
    expect(restore).not.toHaveBeenCalled();
  });

  it("can restore only the requested sheet ids", async () => {
    const restoreGroup = jest.fn();
    const restoreBookings = jest.fn();
    registerRestorableCoordinatorSheet({
      id: "group-booking-create",
      isOpen: () => true,
      hide: () => setCoordinatorSheetVisible("group-booking-create", false),
      restore: restoreGroup,
    });
    registerRestorableCoordinatorSheet({
      id: "bookings-journey",
      isOpen: () => true,
      hide: () => setCoordinatorSheetVisible("bookings-journey", false),
      restore: restoreBookings,
    });
    setCoordinatorSheetVisible("group-booking-create", true);
    setCoordinatorSheetVisible("bookings-journey", true);
    await withCoordinatorSheetsHiddenForGlobalOverlay(() => {});
    restorePendingCoordinatorSheets(["group-booking-create"]);
    expect(restoreGroup).toHaveBeenCalledTimes(1);
    expect(restoreBookings).not.toHaveBeenCalled();
    restorePendingCoordinatorSheets(["bookings-journey"]);
    expect(restoreBookings).toHaveBeenCalledTimes(1);
  });

  it("waits past the default hide fallback while a hold sheet stays open", async () => {
    jest.useFakeTimers();
    setCoordinatorSheetVisible("security-challenge", true);
    setCoordinatorSheetHold("security-challenge", true);
    let resolved = false;
    const pending = waitForAllCoordinatorSheetsHidden().then(() => {
      resolved = true;
    });
    await jest.advanceTimersByTimeAsync(900);
    expect(resolved).toBe(false);
    setCoordinatorSheetVisible("security-challenge", false);
    await pending;
    expect(resolved).toBe(true);
    jest.useRealTimers();
  });

  it("does not unregister a newer restorable handle with the same id", async () => {
    const restoreOld = jest.fn();
    const restoreNew = jest.fn();
    const unregisterOld = registerRestorableCoordinatorSheet({
      id: "shared-overlay",
      isOpen: () => false,
      hide: () => {},
      restore: restoreOld,
    });
    registerRestorableCoordinatorSheet({
      id: "shared-overlay",
      isOpen: () => true,
      hide: () => setCoordinatorSheetVisible("shared-overlay", false),
      restore: restoreNew,
    });
    unregisterOld();
    setCoordinatorSheetVisible("shared-overlay", true);
    await withCoordinatorSheetsHiddenForGlobalOverlay(() => {});
    restorePendingCoordinatorSheets(["shared-overlay"]);
    expect(restoreOld).not.toHaveBeenCalled();
    expect(restoreNew).toHaveBeenCalledTimes(1);
  });

  it("can cancel every pending restore", async () => {
    const restore = jest.fn();
    registerRestorableCoordinatorSheet({
      id: "group-booking-create",
      isOpen: () => true,
      hide: () => setCoordinatorSheetVisible("group-booking-create", false),
      restore,
    });
    setCoordinatorSheetVisible("group-booking-create", true);
    await withCoordinatorSheetsHiddenForGlobalOverlay(() => {});
    cancelPendingCoordinatorRestore();
    restorePendingCoordinatorSheets();
    expect(restore).not.toHaveBeenCalled();
  });

  it("waits for a child sheet whose coordinator id differs from the parent overlay", async () => {
    jest.useFakeTimers();
    let overlayOpen = true;
    registerRestorableCoordinatorSheet({
      id: "booking-detail-overlay",
      isOpen: () => overlayOpen,
      hide: () => {
        overlayOpen = false;
      },
      restore: () => {
        overlayOpen = true;
      },
    });
    setCoordinatorSheetVisible("booking-detail-overlay", true);
    setCoordinatorSheetVisible("yoco-payment-sheet:child", true);
    overlayOpen = false;

    let resolved = false;
    const pending = waitForClosingCoordinatorSheets().then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    setCoordinatorSheetVisible("booking-detail-overlay", false);
    setCoordinatorSheetVisible("yoco-payment-sheet:child", false);
    await pending;
    expect(resolved).toBe(true);
    jest.useRealTimers();
  });
});