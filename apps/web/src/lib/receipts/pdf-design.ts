import type PDFDocument from "pdfkit";
import { statusToneColors } from "@beautonomi/utils";

type PdfDoc = InstanceType<typeof PDFDocument>;

export const RECEIPT_PDF = {
  ink: "#111827",
  muted: "#6B7280",
  faint: "#F8FAFC",
  line: "#E5E7EB",
  brand: "#FF0077",
  brandDark: "#BE185D",
  success: "#047857",
  warning: "#B45309",
  danger: "#B91C1C",
};

export function moneyPdf(amount: number | undefined, currency = "ZAR", locale = "en-ZA") {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(Number(amount || 0));
}

export function formatPdfDate(value?: string | null, locale = "en-ZA") {
  if (!value) return "-";
  return new Date(value).toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function drawPdfHeader(
  doc: PdfDoc,
  opts: {
    title: string;
    subtitle?: string;
    documentNumber?: string;
    status?: string;
    /** Colours the badge from the shared status tone scale; brand pink when omitted. */
    statusTone?: string | null;
    note?: string | null;
  },
) {
  if (opts.note) {
    doc
      .fontSize(9)
      .fillColor(RECEIPT_PDF.muted)
      .text(opts.note, 50, doc.y, { width: 495, align: "center" });
    doc.moveDown(0.8);
  }

  const y = doc.y;
  doc
    .roundedRect(50, y, 495, 84, 18)
    .fillAndStroke(RECEIPT_PDF.faint, RECEIPT_PDF.line);

  doc
    .fontSize(9)
    .fillColor(RECEIPT_PDF.brand)
    .text("BEAUTONOMI", 74, y + 18, { characterSpacing: 1.4 });
  doc.fontSize(25).fillColor(RECEIPT_PDF.ink).text(opts.title, 74, y + 34, { width: 295 });

  if (opts.subtitle) {
    doc.fontSize(9).fillColor(RECEIPT_PDF.muted).text(opts.subtitle, 74, y + 63, { width: 310 });
  }

  const badge = opts.status?.trim();
  if (badge) {
    const label = badge.length > 22 ? `${badge.slice(0, 20)}…` : badge;
    doc.fontSize(8);
    const textWidth = doc.widthOfString(label.toUpperCase());
    const badgeW = Math.min(180, Math.max(90, textWidth + 24));
    const badgeX = 545 - badgeW;
    const toneColors = opts.statusTone ? statusToneColors(opts.statusTone) : null;
    doc.roundedRect(badgeX, y + 18, badgeW, 24, 12).fill(toneColors?.bg ?? "#FDF2F8");
    doc
      .fillColor(toneColors?.fg ?? RECEIPT_PDF.brandDark)
      .text(label.toUpperCase(), badgeX + 6, y + 25, { width: badgeW - 12, align: "center" });
  }

  if (opts.documentNumber) {
    doc.fontSize(9).fillColor(RECEIPT_PDF.muted).text("Document no.", 410, y + 52, { width: 111, align: "right" });
    doc.fontSize(11).fillColor(RECEIPT_PDF.ink).text(opts.documentNumber, 410, y + 65, { width: 111, align: "right" });
  }

  doc.y = y + 104;
}

export function drawPdfInfoGrid(
  doc: PdfDoc,
  columns: Array<{ label: string; lines: Array<string | null | undefined> }>,
) {
  const gap = 14;
  const width = (495 - gap * (columns.length - 1)) / columns.length;
  const startY = doc.y;
  const heights = columns.map((col) => 34 + col.lines.filter(Boolean).length * 12);
  const height = Math.max(...heights, 68);

  columns.forEach((col, index) => {
    const x = 50 + index * (width + gap);
    doc.roundedRect(x, startY, width, height, 12).fillAndStroke("#FFFFFF", RECEIPT_PDF.line);
    doc.fontSize(8).fillColor(RECEIPT_PDF.muted).text(col.label.toUpperCase(), x + 14, startY + 13, { width: width - 28 });
    let y = startY + 30;
    for (const line of col.lines.filter(Boolean)) {
      doc.fontSize(9.5).fillColor(RECEIPT_PDF.ink).text(String(line), x + 14, y, { width: width - 28 });
      y += 12;
    }
  });

  doc.y = startY + height + 20;
}

export function drawPdfLineItems(
  doc: PdfDoc,
  items: Array<{ description: string; detail?: string; amount: string }>,
  opts?: { title?: string },
) {
  drawPdfSectionTitle(doc, opts?.title || "Line items");
  const startX = 50;
  const width = 495;
  const headerY = doc.y;
  doc.roundedRect(startX, headerY, width, 26, 8).fill("#F9FAFB");
  doc.fontSize(8).fillColor(RECEIPT_PDF.muted).text("DESCRIPTION", startX + 14, headerY + 9, { width: 330 });
  doc.text("AMOUNT", startX + 390, headerY + 9, { width: 90, align: "right" });
  doc.y = headerY + 34;

  for (const item of items.length ? items : [{ description: "No line items", amount: "" }]) {
    ensurePdfSpace(doc, 42);
    const rowY = doc.y;
    doc.fontSize(10).fillColor(RECEIPT_PDF.ink).text(item.description, startX + 14, rowY, { width: 335 });
    if (item.detail) {
      doc.fontSize(8.5).fillColor(RECEIPT_PDF.muted).text(item.detail, startX + 14, doc.y + 2, { width: 335 });
    }
    doc.fontSize(10).fillColor(RECEIPT_PDF.ink).text(item.amount, startX + 390, rowY, { width: 90, align: "right" });
    doc.y = Math.max(doc.y, rowY + (item.detail ? 30 : 20));
    doc.moveTo(startX + 14, doc.y).lineTo(startX + width - 14, doc.y).strokeColor(RECEIPT_PDF.line).lineWidth(0.5).stroke();
    doc.moveDown(0.45);
  }
}

export function drawPdfTotals(
  doc: PdfDoc,
  rows: Array<{ label: string; value: string; tone?: "muted" | "success" | "danger" | "warning" }>,
  total: { label: string; value: string },
) {
  ensurePdfSpace(doc, 130);
  const x = 330;
  const y = doc.y + 8;
  doc.roundedRect(x, y, 215, 34 + rows.length * 21 + 36, 14).fillAndStroke("#FFFFFF", RECEIPT_PDF.line);
  let cursor = y + 16;
  for (const row of rows) {
    const color =
      row.tone === "success" ? RECEIPT_PDF.success :
      row.tone === "danger" ? RECEIPT_PDF.danger :
      row.tone === "warning" ? RECEIPT_PDF.warning :
      RECEIPT_PDF.ink;
    doc.fontSize(9).fillColor(RECEIPT_PDF.muted).text(row.label, x + 16, cursor, { width: 105 });
    doc.fontSize(9).fillColor(color).text(row.value, x + 122, cursor, { width: 77, align: "right" });
    cursor += 21;
  }
  doc.moveTo(x + 16, cursor).lineTo(x + 199, cursor).strokeColor(RECEIPT_PDF.line).lineWidth(1).stroke();
  cursor += 15;
  doc.fontSize(12).fillColor(RECEIPT_PDF.ink).text(total.label, x + 16, cursor, { width: 85 });
  doc.fontSize(13).fillColor(RECEIPT_PDF.ink).text(total.value, x + 102, cursor - 1, { width: 97, align: "right" });
  doc.y = y + 34 + rows.length * 21 + 48;
}

/**
 * Canonical user-facing label for `booking_payments.payment_method` /
 * `payment_provider`. Centralised so customer/provider PDF + JSON receipts and
 * mobile/web detail screens never disagree.
 */
export { formatPaymentMethodLabel } from "@beautonomi/utils";

/**
 * Payments table: lists each completed `booking_payments` row with method label.
 * Renders inside a section so receipts can show wallet+card splits, gift+card
 * splits, deposits, and balance settlements with one line per payment.
 */
export function drawPdfPayments(
  doc: PdfDoc,
  rows: Array<{
    label: string;
    detail?: string | null;
    amount: string;
    tone?: "success" | "warning" | "muted";
  }>,
  opts?: { title?: string },
) {
  if (rows.length === 0) return;
  ensurePdfSpace(doc, 32 + rows.length * 22);
  drawPdfSectionTitle(doc, opts?.title || "Payments");
  const startX = 50;
  const width = 495;
  const headerY = doc.y;
  doc.roundedRect(startX, headerY, width, 22, 8).fill("#F9FAFB");
  doc.fontSize(8).fillColor(RECEIPT_PDF.muted).text("METHOD", startX + 14, headerY + 7, { width: 330 });
  doc.text("AMOUNT", startX + 390, headerY + 7, { width: 90, align: "right" });
  doc.y = headerY + 30;
  for (const row of rows) {
    ensurePdfSpace(doc, 26);
    const rowY = doc.y;
    const tone =
      row.tone === "success" ? RECEIPT_PDF.success :
      row.tone === "warning" ? RECEIPT_PDF.warning :
      RECEIPT_PDF.ink;
    doc.fontSize(10).fillColor(RECEIPT_PDF.ink).text(row.label, startX + 14, rowY, { width: 335 });
    if (row.detail) {
      doc.fontSize(8.5).fillColor(RECEIPT_PDF.muted).text(row.detail, startX + 14, doc.y + 2, { width: 335 });
    }
    doc.fontSize(10).fillColor(tone).text(row.amount, startX + 390, rowY, { width: 90, align: "right" });
    doc.y = Math.max(doc.y, rowY + (row.detail ? 28 : 18));
    doc.moveTo(startX + 14, doc.y).lineTo(startX + width - 14, doc.y).strokeColor(RECEIPT_PDF.line).lineWidth(0.5).stroke();
    doc.moveDown(0.35);
  }
}

export type PdfBookingStatement = {
  currency?: string;
  payment_state_label?: string;
  charges?: Array<{
    description?: string;
    amount?: number;
    status?: string;
    refunded_amount?: number;
    net_amount?: number;
    paid_at?: string | null;
  }>;
  payments?: Array<{ label?: string; amount?: number; created_at?: string | null; status?: string }>;
  refunds?: Array<{ amount?: number; created_at?: string | null; refund_method?: string | null }>;
  totals?: {
    booking_total?: number;
    charges_total?: number;
    gross_paid?: number;
    refunded?: number;
    net_paid?: number;
    balance_due?: number;
  };
};

function chargePdfDetail(
  charge: NonNullable<PdfBookingStatement["charges"]>[number],
  currency: string,
): string {
  const status = String(charge.status ?? "").toLowerCase();
  const refunded = Number(charge.refunded_amount ?? 0);
  const paidOn = charge.paid_at ? formatPdfDate(charge.paid_at) : null;
  if (status === "refunded" || (refunded > 0 && refunded + 0.009 >= Number(charge.amount ?? 0))) {
    return paidOn ? `Paid ${paidOn}, refunded (${moneyPdf(refunded || Number(charge.amount ?? 0), currency)})` : "Refunded";
  }
  if (status === "partially_refunded" || refunded > 0) {
    return paidOn
      ? `Paid ${paidOn}, partially refunded (${moneyPdf(refunded, currency)})`
      : `Partially refunded (${moneyPdf(refunded, currency)})`;
  }
  if (status === "paid") return paidOn ? `Paid ${paidOn}` : "Paid";
  if (status === "pending") return "Pending approval";
  if (status === "approved") return "Awaiting payment";
  if (status === "rejected") return "Declined";
  if (status === "refunded") return "Refunded";
  if (status === "partially_refunded") return "Partially refunded";
  return "Extra charge";
}

/** Shared extra-charge, payment, refund, and net-paid block for booking PDFs. */
export function drawBookingStatement(
  doc: PdfDoc,
  statement: PdfBookingStatement | null | undefined,
  audience: "customer" | "provider",
) {
  if (!statement) return;
  const currency = statement.currency || "ZAR";
  const charges = statement.charges ?? [];
  if (charges.length > 0) {
    doc.moveDown(0.4);
    drawPdfLineItems(
      doc,
      charges.map((charge) => ({
        description: charge.description || "Extra charge",
        detail: chargePdfDetail(charge, currency),
        amount: moneyPdf(Number(charge.amount || 0), currency),
      })),
      { title: "Extra charges" },
    );
  }
  const payments = statement.payments ?? [];
  if (payments.length > 0) {
    doc.moveDown(0.4);
    drawPdfPayments(
      doc,
      payments.map((p) => ({
        label: p.label || "Payment",
        detail: p.created_at ? formatPdfDate(p.created_at) : null,
        amount: moneyPdf(Number(p.amount || 0), currency),
        tone: "success" as const,
      })),
    );
  }
  const refunds = statement.refunds ?? [];
  if (refunds.length > 0) {
    doc.moveDown(0.4);
    drawPdfPayments(
      doc,
      refunds.map((r) => ({
        label: "Refund",
        detail: r.created_at ? formatPdfDate(r.created_at) : r.refund_method ?? null,
        amount: `-${moneyPdf(Number(r.amount || 0), currency)}`,
        tone: "warning" as const,
      })),
      { title: "Refunds" },
    );
  }
  const t = statement.totals ?? {};
  const rows = [
    ...(Number(t.gross_paid || 0) > 0
      ? [{ label: "Gross paid", value: moneyPdf(Number(t.gross_paid), currency) }]
      : []),
    ...(Number(t.refunded || 0) > 0
      ? [{ label: "Refunded", value: `-${moneyPdf(Number(t.refunded), currency)}`, tone: "warning" as const }]
      : []),
    ...(Number(t.net_paid || 0) > 0
      ? [{ label: "Net paid", value: moneyPdf(Number(t.net_paid), currency) }]
      : []),
    ...(Number(t.balance_due || 0) > 0
      ? [{ label: "Balance due", value: moneyPdf(Number(t.balance_due), currency), tone: "danger" as const }]
      : [{ label: "Settled", value: moneyPdf(0, currency), tone: "success" as const }]),
  ];
  if (rows.length > 0) {
    drawPdfTotals(doc, rows, {
      label: audience === "provider" ? "Net paid" : "Net paid",
      value: moneyPdf(Number(t.net_paid || 0), currency),
    });
  }
}

export function drawPdfFooter(doc: PdfDoc, text?: string | null) {
  if (!text) return;
  ensurePdfSpace(doc, 70);
  doc.moveDown(0.8);
  doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor(RECEIPT_PDF.line).lineWidth(0.5).stroke();
  doc.moveDown(0.5);
  doc.fontSize(8.5).fillColor(RECEIPT_PDF.muted).text(text, 70, doc.y, { width: 455, align: "center" });
}

export function drawPdfSectionTitle(doc: PdfDoc, title: string) {
  ensurePdfSpace(doc, 32);
  doc.fontSize(9).fillColor(RECEIPT_PDF.brandDark).text(title.toUpperCase(), 50, doc.y, { characterSpacing: 0.6 });
  doc.moveDown(0.5);
}

export function ensurePdfSpace(doc: PdfDoc, needed: number) {
  if (doc.y + needed > doc.page.height - 70) {
    doc.addPage();
  }
}
