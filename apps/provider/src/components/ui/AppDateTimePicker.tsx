import { useCallback, useRef } from "react";
import { Platform } from "react-native";
import DateTimePicker, { type DateTimePickerEvent } from "@react-native-community/datetimepicker";

type Props = {
  value: Date;
  mode: "date" | "time" | "datetime";
  onChange: (event: DateTimePickerEvent, date?: Date) => void;
  /** Must unmount the picker. Called on Android as soon as the dialog closes; never called on iOS. */
  onClose: () => void;
  minimumDate?: Date;
  maximumDate?: Date;
  is24Hour?: boolean;
};

/**
 * iOS renders an inline wheel. Android always opens a native dialog, whatever `display` is, and reopens
 * it whenever `onChange` or `value` changes while mounted, so it has to be unmounted after each result.
 */
export function AppDateTimePicker({ onChange, onClose, ...props }: Props) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleChange = useCallback((event: DateTimePickerEvent, date?: Date) => {
    if (Platform.OS === "android") onCloseRef.current();
    if (event.type === "dismissed") return;
    onChangeRef.current(event, date);
  }, []);

  return (
    <DateTimePicker
      {...props}
      display={Platform.OS === "ios" ? "spinner" : "default"}
      onChange={handleChange}
    />
  );
}
