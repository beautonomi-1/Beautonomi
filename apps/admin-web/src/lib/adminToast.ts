import { toast } from "sonner";

/** Consistent success / error feedback across the admin SPA (Sonner). */
export const adminToast = {
  success(message: string) {
    toast.success(message);
  },
  error(message: string) {
    toast.error(message, { duration: 6000 });
  },
  warning(message: string, id?: string) {
    toast.warning(message, { duration: 5000, ...(id ? { id } : {}) });
  },
  info(message: string) {
    toast.info(message);
  },
  message(message: string) {
    toast.message(message);
  },
  successWithUndo(message: string, onUndo: () => void) {
    toast.success(message, {
      action: {
        label: "Undo",
        onClick: onUndo,
      },
    });
  },
};
