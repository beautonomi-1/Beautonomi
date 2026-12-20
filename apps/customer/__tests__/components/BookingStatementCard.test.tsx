import { render } from "@testing-library/react-native";


import { BookingStatementCard } from "@/components/booking/BookingStatementCard";

const labels = {
  extraCharges: "Additional charges",
  payments: "Total paid",
  refunds: "Refunded",
  netPaid: "Net paid",
  balanceDue: "Outstanding balance",
  settled: "Settled",
  bookingProtection: "Booking protection",
  bookingProtectionPct: (pct: string) => `Booking protection (${pct}%)`,
  membership: "Membership",
  travel: "Travel fee",
  tip: "Tip",
  subtotal: "Subtotal",
  total: "Total",
  paidOn: (date: string) => `Paid on ${date}`,
  chargePaid: "Paid",
  chargeRefunded: "Refunded",
  chargePartiallyRefunded: "Partially refunded",
};

describe("BookingStatementCard", () => {
  it("renders the BTN-20261219-05145 shape with a refunded extra charge", () => {
    const { getByText, getAllByText, queryByText } = render(
      <BookingStatementCard
        statement={{
          currency: "ZAR",
          payment_state_label: "Partially refunded",
          lines: [{ name: "Cut", total: 60 }],
          charges: [
            {
              id: "c1",
              description: "Pantene cream",
              amount: 20,
              status: "refunded",
              refunded_amount: 20,
              paid_at: "2026-12-19T10:00:00.000Z",
            },
          ],
          payments: [{ label: "Wallet", amount: 193.2 }],
          refunds: [{ amount: 20 }],
          totals: {
            subtotal: 60,
            booking_total: 193.2,
            charges_total: 0,
            gross_paid: 213.2,
            refunded: 20,
            net_paid: 193.2,
            balance_due: 0,
          },
        }}
        labels={labels}
      />,
    );

    expect(getByText("Partially refunded")).toBeTruthy();
    expect(getByText("Pantene cream")).toBeTruthy();
    expect(getAllByText("Refunded").length).toBeGreaterThan(0);
    expect(getByText("Net paid")).toBeTruthy();
    expect(getByText("Settled")).toBeTruthy();
    expect(queryByText("Paid in full")).toBeNull();
  });
});
