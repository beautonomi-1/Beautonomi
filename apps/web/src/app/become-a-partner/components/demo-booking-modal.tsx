"use client";

import React from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { sanitizeEmbedIframeHtml } from "@/lib/html/embed-iframe-html";

type EmbedType = "calendly" | "zoho";

interface DemoBookingModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "calendly" | "zoho" */
  embedType: EmbedType | null;
  /** Calendly: full scheduling URL (e.g. https://calendly.com/username/demo). Zoho: iframe src URL or raw HTML containing iframe */
  embedContent: string | null;
}

/**
 * Renders an in-page embed for demo booking (Calendly or Zoho).
 * Content is driven by CMS: demo_booking_type and demo_booking_embed.
 */
export function DemoBookingModal({
  open,
  onOpenChange,
  embedType,
  embedContent,
}: DemoBookingModalProps) {
  if (!embedContent?.trim()) return null;

  const isCalendly = embedType === "calendly" || !embedType;
  const isZoho = embedType === "zoho";
  // Calendly: content is the scheduling URL (e.g. https://calendly.com/username/demo)
  const calendlyUrl =
    isCalendly && embedContent.trim().toLowerCase().startsWith("https://") ? embedContent.trim() : null;
  const zohoIsIframeHtml = isZoho && embedContent.trim().toLowerCase().includes("<iframe");
  const zohoHtml = zohoIsIframeHtml ? sanitizeEmbedIframeHtml(embedContent) : "";
  const zohoIframeSrc =
    isZoho && !zohoIsIframeHtml && embedContent.trim().toLowerCase().startsWith("https://")
      ? embedContent.trim()
      : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          "max-w-[95vw] w-full max-h-[90vh] overflow-hidden flex flex-col",
          "sm:max-w-[680px] lg:max-w-[900px]"
        )}
      >
        <DialogHeader>
          <DialogTitle>Book a demo</DialogTitle>
        </DialogHeader>
        <div className="flex-1 min-h-0 overflow-hidden rounded-lg border bg-gray-50">
          {isCalendly && calendlyUrl && (
            <iframe
              title="Book a demo"
              src={calendlyUrl}
              className="w-full h-[70vh] min-h-[400px] border-0"
            />
          )}
          {isZoho && zohoIsIframeHtml && zohoHtml && (
            <div
              className="w-full h-[70vh] min-h-[400px] overflow-auto p-2 [&_iframe]:w-full [&_iframe]:h-[calc(70vh-1rem)] [&_iframe]:min-h-[380px]"
              // sanitized-server-side
              dangerouslySetInnerHTML={{ __html: zohoHtml }}
            />
          )}
          {isZoho && zohoIframeSrc && (
            <iframe
              title="Book a demo"
              src={zohoIframeSrc}
              className="w-full h-[70vh] min-h-[400px] border-0"
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
