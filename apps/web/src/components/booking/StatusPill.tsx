import type { ReactNode } from "react";
import { statusToneColors } from "@beautonomi/utils";
import { cn } from "@/lib/utils";

/** Booking payment/charge status pill. Colours come from the shared tone scale. */
export function StatusPill({
  tone,
  children,
  className,
  icon,
}: {
  tone: string | null | undefined;
  children: ReactNode;
  className?: string;
  icon?: ReactNode;
}) {
  const c = statusToneColors(tone);
  return (
    <span
      className={cn(
        "inline-flex w-fit items-center gap-1 rounded-full border px-3 py-1 text-xs font-semibold tracking-tight",
        className,
      )}
      style={{ backgroundColor: c.bg, color: c.fg, borderColor: c.border }}
    >
      {icon}
      {children}
    </span>
  );
}
