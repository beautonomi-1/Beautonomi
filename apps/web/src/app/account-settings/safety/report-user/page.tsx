import { Suspense } from "react";
import ReportUserPageClient from "./ReportUserPageClient";

export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <Suspense fallback={null}>
      <ReportUserPageClient />
    </Suspense>
  );
}
