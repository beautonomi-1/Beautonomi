import { ActionSheetIOS, Alert, Linking, Platform, Share } from "react-native";
import {
  actionSheetAfterSheetsHidden,
  alertAfterSheetsHidden,
  navigateAfterSheetHidden,
  openUrlAfterSheetsHidden,
  promptAfterSheetsHidden,
  runNativeUiAfterSheetsHidden,
  shareAfterSheetsHidden,
} from "@/lib/after-modal-settled";
import {
  registerRestorableCoordinatorSheet,
  resetSheetCoordinatorForTests,
  setCoordinatorSheetVisible,
} from "@/lib/sheet-coordinator";

function registerOpenSheet(id: string) {
  let open = true;
  const hide = jest.fn(() => {
    open = false;
    setCoordinatorSheetVisible(id, false);
  });
  const restore = jest.fn(() => {
    open = true;
  });
  registerRestorableCoordinatorSheet({
    id,
    isOpen: () => open,
    hide,
    restore,
  });
  setCoordinatorSheetVisible(id, true);
  return {
    hide,
    restore,
    close: () => {
      open = false;
    },
  };
}

describe("alertAfterSheetsHidden", () => {
  beforeEach(() => {
    resetSheetCoordinatorForTests();
    jest.spyOn(Alert, "alert").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("presents the alert without hiding a stable sheet", () => {
    const sheet = registerOpenSheet("group-booking-create");

    alertAfterSheetsHidden("Title", "Body");

    expect(sheet.hide).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith("Title", "Body", undefined, undefined);
  });
});

describe("promptAfterSheetsHidden", () => {
  beforeEach(() => {
    resetSheetCoordinatorForTests();
    jest.spyOn(Alert, "prompt").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("presents the prompt without hiding a stable sheet", () => {
    const sheet = registerOpenSheet("custom-request-overlay");

    promptAfterSheetsHidden("Decline", "Reason", [{ text: "Cancel", style: "cancel" }], "plain-text");

    expect(sheet.hide).not.toHaveBeenCalled();
    expect(Alert.prompt).toHaveBeenCalled();
  });
});

describe("actionSheetAfterSheetsHidden", () => {
  beforeEach(() => {
    resetSheetCoordinatorForTests();
    jest.useFakeTimers();
    jest.spyOn(ActionSheetIOS, "showActionSheetWithOptions").mockImplementation((_options, callback) => {
      callback(1);
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("waits for a closing sheet before presenting the action sheet", async () => {
    expect(Platform.OS).toBe("ios");
    const sheet = registerOpenSheet("group-booking-create");
    sheet.close();

    const onSelect = jest.fn();
    actionSheetAfterSheetsHidden({ options: ["Cancel", "Copy"], cancelButtonIndex: 0 }, onSelect);
    await Promise.resolve();
    expect(ActionSheetIOS.showActionSheetWithOptions).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(50);
    expect(ActionSheetIOS.showActionSheetWithOptions).not.toHaveBeenCalled();

    setCoordinatorSheetVisible("group-booking-create", false);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(0);

    expect(sheet.hide).not.toHaveBeenCalled();
    expect(ActionSheetIOS.showActionSheetWithOptions).toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith(1);
    expect(sheet.restore).not.toHaveBeenCalled();
  });
});

describe("shareAfterSheetsHidden", () => {
  beforeEach(() => {
    resetSheetCoordinatorForTests();
    jest.useFakeTimers();
    jest.spyOn(Share, "share").mockResolvedValue({ action: "sharedAction" });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("presents the share sheet over a stable sheet after the state commit", async () => {
    const sheet = registerOpenSheet("group-paystack-terminal");

    const pending = shareAfterSheetsHidden({ message: "Pay link" });
    await Promise.resolve();
    expect(Share.share).not.toHaveBeenCalled();

    jest.advanceTimersByTime(50);
    await pending;

    expect(sheet.hide).not.toHaveBeenCalled();
    expect(Share.share).toHaveBeenCalled();
    expect(sheet.restore).not.toHaveBeenCalled();
  });
});

describe("openUrlAfterSheetsHidden", () => {
  beforeEach(() => {
    resetSheetCoordinatorForTests();
    jest.useFakeTimers();
    jest.spyOn(Linking, "openURL").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("opens a URL over a stable sheet after the state commit", async () => {
    const sheet = registerOpenSheet("booking-detail-overlay");

    const pending = openUrlAfterSheetsHidden("https://example.com");
    await Promise.resolve();
    jest.advanceTimersByTime(50);
    await pending;

    expect(sheet.hide).not.toHaveBeenCalled();
    expect(Linking.openURL).toHaveBeenCalledWith("https://example.com");
    expect(sheet.restore).not.toHaveBeenCalled();
  });
});

describe("runNativeUiAfterSheetsHidden", () => {
  beforeEach(() => {
    resetSheetCoordinatorForTests();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("runs native UI over a stable sheet without hiding it", async () => {
    const sheet = registerOpenSheet("poster-overlay");
    const action = jest.fn(async () => "ok");

    const pending = runNativeUiAfterSheetsHidden(action);
    await Promise.resolve();
    jest.advanceTimersByTime(50);
    await expect(pending).resolves.toBe("ok");

    expect(sheet.hide).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(1);
    expect(sheet.restore).not.toHaveBeenCalled();
  });
});

describe("navigateAfterSheetHidden", () => {
  beforeEach(() => {
    resetSheetCoordinatorForTests();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("hides restorable sheets before navigating", async () => {
    const sheet = registerOpenSheet("in-app-browser-source");

    const navigate = jest.fn();
    navigateAfterSheetHidden(navigate);
    await Promise.resolve();
    jest.advanceTimersByTime(50);
    await Promise.resolve();
    jest.advanceTimersByTime(900);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(sheet.hide).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(sheet.restore).not.toHaveBeenCalled();
  });
});
