import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Modal,
  Platform,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import { Ionicons } from "@expo/vector-icons";
import { twStyle } from "@/lib/twStyle";
import { isArrivalQrPayloadString } from "@/lib/arrival-qr-payload";
import { openAppSettings } from "@/lib/native-permissions";
import { useTranslation } from "@beautonomi/i18n";
import { useTrackedRestorableOverlay } from "@/hooks/useTrackedRestorableOverlay";

/** Pause before accepting another scan after a failed verify (camera keeps seeing the same QR). */
const RESCAN_COOLDOWN_MS = 2500;

type Props = {
  visible: boolean;
  onClose: () => void;
  /** Return `true` when verification succeeded (modal usually closes). */
  onValidScan: (jsonPayload: string) => boolean | void | Promise<boolean | void>;
  /** Parent is calling verify-qr — block duplicate barcode events. */
  busy?: boolean;
  errorMessage?: string | null;
};

export function ArrivalQrScannerModal({
  visible,
  onClose,
  onValidScan,
  busy = false,
  errorMessage = null,
}: Props) {
  const { t } = useTranslation();
  const qr = (key: string) => t(`provider.mobile.components.arrivalQrScanner.${key}`) as string;
  const [permission, requestPermission, getPermission] = useCameraPermissions();
  const [cameraReady, setCameraReady] = useState(false);
  const [locked, setLocked] = useState(false);
  const overlayId = `arrival-qr-scanner:${useId()}`;
  useTrackedRestorableOverlay(overlayId, visible, onClose, () => {});
  const scanGateRef = useRef(false);
  const lastPayloadRef = useRef<string | null>(null);
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCooldown = useCallback(() => {
    if (cooldownTimerRef.current) {
      clearTimeout(cooldownTimerRef.current);
      cooldownTimerRef.current = null;
    }
  }, []);

  const releaseScanLock = useCallback(() => {
    scanGateRef.current = false;
    lastPayloadRef.current = null;
    setLocked(false);
  }, []);

  useEffect(() => {
    if (!visible) {
      clearCooldown();
      releaseScanLock();
      setCameraReady(false);
      return;
    }
    void getPermission();
    if (!permission?.granted && permission?.canAskAgain !== false) {
      void requestPermission();
    }
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void getPermission();
      }
    });
    return () => {
      try {
        (sub as unknown as { remove?: () => void } | undefined)?.remove?.();
      } catch {
        // ignore
      }
    };
  }, [clearCooldown, getPermission, permission?.canAskAgain, permission?.granted, releaseScanLock, requestPermission, visible]);

  /** After a failed verify, wait before accepting another scan (camera keeps seeing the same QR). */
  useEffect(() => {
    if (visible && !busy && locked) {
      clearCooldown();
      cooldownTimerRef.current = setTimeout(() => {
        releaseScanLock();
      }, RESCAN_COOLDOWN_MS);
      return () => clearCooldown();
    }
    return undefined;
  }, [busy, clearCooldown, locked, releaseScanLock, visible]);

  const handleBarcode = useCallback(
    (result: BarcodeScanningResult) => {
      if (busy || locked || scanGateRef.current) return;
      const data = (result.data ?? "").trim();
      if (!isArrivalQrPayloadString(data)) return;
      if (lastPayloadRef.current === data) return;

      scanGateRef.current = true;
      lastPayloadRef.current = data;
      setLocked(true);
      clearCooldown();

      void (async () => {
        try {
          const ok = await Promise.resolve(onValidScan(data));
          if (ok === true) {
            return;
          }
        } catch {
          // Parent surfaces errors; cooldown effect re-enables scanning.
        }
      })();
    },
    [busy, clearCooldown, locked, onValidScan]
  );

  const scanningPaused = busy || locked;

  if (Platform.OS === "web") {
    return (
      <Modal visible={visible} animationType="fade" transparent>
        <View style={twStyle("flex-1 bg-black/70 justify-center px-6")}>
          <View style={twStyle("bg-white rounded-2xl p-5")}>
            <Text style={twStyle("text-base font-semibold text-gray-900 mb-2")}>{qr("webTitle")}</Text>
            <Text style={twStyle("text-sm text-gray-600 mb-4")}>
              {qr("webBody")}
            </Text>
            <TouchableOpacity
              onPress={onClose}
              style={twStyle("bg-primary py-3 rounded-xl items-center")}
              accessibilityRole="button"
              accessibilityLabel={qr("closeA11y")}
            >
              <Text style={twStyle("text-white font-semibold")}>{qr("close")}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    );
  }

  return (
    <Modal visible={visible} animationType="slide">
      <View style={twStyle("flex-1 bg-black")}>
        <View style={twStyle("flex-row items-center justify-between px-4 pt-12 pb-3 bg-black")}>
          <Text style={twStyle("text-white text-lg font-semibold")}>{qr("title")}</Text>
          <TouchableOpacity
            onPress={onClose}
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            accessibilityRole="button"
            accessibilityLabel={qr("closeScannerA11y")}
          >
            <Ionicons name="close" size={28} color="#fff" />
          </TouchableOpacity>
        </View>

        {!permission?.granted ? (
          <View style={twStyle("flex-1 justify-center px-6")}>
            <Text style={twStyle("text-white text-center mb-4")}>
              {qr("cameraNeeded")}
            </Text>
            <TouchableOpacity
              onPress={() => {
                if (permission?.canAskAgain === false) {
                  void openAppSettings();
                  return;
                }
                void requestPermission();
              }}
              style={twStyle("bg-primary py-3 rounded-xl items-center")}
              accessibilityRole="button"
              accessibilityLabel={permission?.canAskAgain === false ? qr("openSettingsA11y") : qr("continueA11y")}
            >
              <Text style={twStyle("text-white font-semibold")}>
                {permission?.canAskAgain === false ? qr("openSettings") : qr("continue")}
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View style={twStyle("flex-1")}>
            <CameraView
              style={twStyle("flex-1")}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onCameraReady={() => setCameraReady(true)}
              onBarcodeScanned={cameraReady && !scanningPaused ? handleBarcode : undefined}
            />
            {!cameraReady ? (
              <View
                style={twStyle("absolute inset-0 items-center justify-center bg-black/60")}
                pointerEvents="none"
              >
                <ActivityIndicator size="large" color="#fff" />
              </View>
            ) : null}
            {scanningPaused ? (
              <View style={twStyle("absolute inset-0 items-center justify-center bg-black/50")}>
                <ActivityIndicator size="large" color="#fff" />
                <Text style={twStyle("text-white text-sm mt-3 px-6 text-center")}>
                  {busy ? qr("verifying") : qr("holdSteady")}
                </Text>
              </View>
            ) : null}
            {errorMessage ? (
              <View style={twStyle("absolute bottom-24 left-4 right-4 rounded-xl bg-red-600/90 p-3")}>
                <Text style={twStyle("text-center text-sm text-white")}>{errorMessage}</Text>
              </View>
            ) : null}
            <View
              style={twStyle("absolute bottom-0 left-0 right-0 pb-10 pt-4 px-4 bg-black/70")}
              pointerEvents="none"
            >
              <Text style={twStyle("text-white text-center text-sm")}>
                {qr("pointCamera")}
              </Text>
            </View>
          </View>
        )}
      </View>
    </Modal>
  );
}
