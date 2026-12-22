import React from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import AccountSettingsNavbar from "@/components/layout/account-settings-navbar";
import Footer from "@/components/layout/footer";
import BottomNav from "@/components/layout/bottom-nav";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getServerUserSafe } from "@/lib/supabase/auth-errors";
import { AccountShellClient } from "./_shell/AccountShellClient";
import { REQUEST_PATH_HEADER, safeRelativeRequestPath } from "@/lib/http/request-path-header";

export default async function AccountSettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await getSupabaseServer();
  const user = await getServerUserSafe(supabase);

  if (!user) {
    const headerStore = await headers();
    const requested = safeRelativeRequestPath(headerStore.get(REQUEST_PATH_HEADER));
    const redirectPath =
      requested && requested.startsWith("/account-settings") ? requested : "/account-settings";
    redirect(`/?login=true&redirect=${encodeURIComponent(redirectPath)}`);
  }

  return (
    <div className="min-h-screen bg-white w-full max-w-full">
      <AccountSettingsNavbar />
      <AccountShellClient>
        <main className="min-h-screen pb-20 md:pb-0 w-full max-w-full overflow-x-hidden">
          {children}
        </main>
      </AccountShellClient>
      <Footer />
      <BottomNav />
    </div>
  );
}
