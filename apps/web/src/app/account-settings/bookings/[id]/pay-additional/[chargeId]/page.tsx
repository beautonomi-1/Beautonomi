import { Suspense } from "react";
import { NativeAppCheckoutBounce } from "@/components/payments/NativeAppCheckoutBounce";
import BookingsIdPayAdditionalChargeIdPageClient from "./BookingsIdPayAdditionalChargeIdPageClient";

export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <>
      <Suspense fallback={null}>
        <NativeAppCheckoutBounce />
      </Suspense>
      <BookingsIdPayAdditionalChargeIdPageClient />
    </>
  );
}
