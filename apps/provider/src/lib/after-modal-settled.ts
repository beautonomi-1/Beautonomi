import {
  ActionSheetIOS,
  Alert,
  Linking,
  Platform,
  Share,
  type ActionSheetIOSOptions,
  type AlertButton,
  type AlertOptions,
  type ShareAction,
  type ShareContent,
  type ShareOptions,
} from "react-native";
import {
  hasOpenCoordinatorSheets,
  waitForAllCoordinatorSheetsHidden,
  waitForClosingCoordinatorSheets,
  withCoordinatorSheetsHiddenForGlobalOverlay,
} from "@/lib/sheet-coordinator";

/** Lets a `setVisible(false)` made in the same handler commit, so closing sheets are seen as closing. */
const STATE_COMMIT_MS = 50;

function afterStateCommit(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, STATE_COMMIT_MS));
}

/**
 * iOS presents native UI from the topmost view controller, which is safe over a stable sheet and unsafe
 * only while one is dismissing. Open sheets stay open: hiding them resets the forms inside.
 */
async function waitForSheetTransitions(): Promise<void> {
  if (!hasOpenCoordinatorSheets()) return;
  await afterStateCommit();
  await waitForClosingCoordinatorSheets();
}

/** Prefer this over InteractionManager.runAfterInteractions when a Modal/BottomSheet is closing. */
export function runAfterModalDismissed(action: () => void): void {
  void waitForAllCoordinatorSheetsHidden().then(action);
}

/**
 * Hide any open sheet, then navigate. Sheets the caller has just closed stay closed; sheets that were
 * still open come back when the screen regains focus.
 */
export function navigateAfterSheetHidden(navigate: () => void): void {
  void (async () => {
    if (hasOpenCoordinatorSheets()) await afterStateCommit();
    await withCoordinatorSheetsHiddenForGlobalOverlay(navigate);
  })();
}

/**
 * Show an alert over whatever is open. React Native presents iOS alerts in their own window above every
 * modal, and Android alerts are separate dialogs, so sheets do not need to be hidden.
 */
export function alertAfterSheetsHidden(
  title: string,
  message?: string | null,
  buttons?: AlertButton[],
  options?: AlertOptions,
): void {
  Alert.alert(title, message ?? undefined, buttons, options);
}

type PromptButton = {
  text?: string;
  onPress?: (value?: string) => unknown;
  style?: AlertButton["style"];
};

/** iOS text prompt. Uses the same alert window as `alertAfterSheetsHidden`. */
export function promptAfterSheetsHidden(
  title: string,
  message?: string | null,
  buttons?: PromptButton[],
  type?: "default" | "plain-text" | "secure-text" | "login-password",
  defaultValue?: string,
  keyboardType?: string,
): void {
  Alert.prompt(
    title,
    message ?? undefined,
    buttons as Parameters<typeof Alert.prompt>[2],
    type,
    defaultValue,
    keyboardType,
  );
}

/** Wait for closing sheets, then present an iOS action sheet. */
export function actionSheetAfterSheetsHidden(
  options: ActionSheetIOSOptions,
  callback: (buttonIndex: number) => unknown,
): void {
  if (Platform.OS !== "ios") return;
  void waitForSheetTransitions().then(() => {
    ActionSheetIOS.showActionSheetWithOptions(options, (buttonIndex) => {
      void callback(buttonIndex);
    });
  });
}

/** Wait for closing sheets, then run native UI (share sheet, picker, browser, print). */
export async function runNativeUiAfterSheetsHidden<T>(action: () => Promise<T>): Promise<T> {
  await waitForSheetTransitions();
  return action();
}

/** Wait for closing sheets, then present the system share sheet. */
export function shareAfterSheetsHidden(
  content: ShareContent,
  options?: ShareOptions,
): Promise<ShareAction> {
  return runNativeUiAfterSheetsHidden(() => Share.share(content, options));
}

/** Wait for closing sheets, then open a URL that can present system UI. */
export function openUrlAfterSheetsHidden(url: string): Promise<void> {
  return runNativeUiAfterSheetsHidden(() => Linking.openURL(url));
}
