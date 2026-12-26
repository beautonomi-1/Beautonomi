import { useState, useCallback, useMemo } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  TextInput,
  Alert,
  FlatList,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useApi, useApiPost, useApiMutation } from "@/hooks/useApi";
import { api } from "@/lib/api-client";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { ActionButton } from "@/components/ui/ActionButton";
import { LoadingState } from "@/components/ui/LoadingState";
import { ErrorState } from "@/components/ui/ErrorState";
import { StatCard } from "@/components/ui/StatCard";
import { twStyle } from "@/lib/twStyle";
import { getTenantDefaultCurrency } from "@/lib/config-bundle";
import { LAST_RESORT_CURRENCY } from "@beautonomi/utils";
import { verticalFlatListPerf } from "@/lib/flatListPerformance";
import { useTranslation } from "@beautonomi/i18n";
import {
  normalizeProviderPayoutRail,
  providerPayoutRailUsesStripeConnect,
  type ProviderPayoutRail,
} from "@/lib/payments/providerPayoutRail";
import { openUrlAfterSheetsHidden, alertAfterSheetsHidden  } from "@/lib/after-modal-settled";

interface PayoutAccount {
  id: string;
  account_name: string;
  bank_name: string | null;
  account_number_last4: string;
  currency: string;
  active: boolean;
  is_primary?: boolean;
  created_at: string;
}

interface BankOption {
  id: number | string;
  code: string;
  name: string;
  country: string;
  currency: string;
  /** Paystack recipient type for this bank (e.g. "basa" for ZA, "nuban" for NG). */
  type?: string;
}

const SUPPORTED_COUNTRIES = [
  { code: "ZA", label: "South Africa", currency: LAST_RESORT_CURRENCY },
  { code: "NG", label: "Nigeria", currency: "NGN" },
  { code: "GH", label: "Ghana", currency: "GHS" },
  { code: "KE", label: "Kenya", currency: "KES" },
];

export default function PayoutAccountsScreen() {
  const { t } = useTranslation();
  const pa = (key: string, opts?: Record<string, unknown>) =>
    t(`provider.mobile.screens.payoutAccounts.${key}`, opts) as string;
  const [refreshing, setRefreshing] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [showBankPicker, setShowBankPicker] = useState(false);
  const [form, setForm] = useState({
    country: "ZA",
    currency: getTenantDefaultCurrency(),
    account_number: "",
    bank_code: "",
    bank_name: "",
    account_name: "",
  });

  const { data: accounts, loading, error: accountsError, refresh } = useApi<PayoutAccount[]>(
    "/api/provider/payout-accounts"
  );
  const { data: payoutUiOptions, refresh: refreshPayoutOptions } = useApi<{
    show_verify_account_button: boolean;
    payout_rail?: ProviderPayoutRail;
    stripe_connect?: {
      connect_account_id?: string | null;
      onboarding_complete?: boolean;
      external_account_last4?: string | null;
    } | null;
  }>("/api/provider/payout-accounts/options", { staleTimeMs: 60_000 });
  const showVerifyAccountButton = payoutUiOptions?.show_verify_account_button !== false;
  const payoutRail = normalizeProviderPayoutRail(payoutUiOptions?.payout_rail);
  const stripeConnect = payoutUiOptions?.stripe_connect;
  const stripePayoutReady = Boolean(stripeConnect?.onboarding_complete);
  const [connectingStripe, setConnectingStripe] = useState(false);
  const { data: banksData, loading: banksLoading, refresh: refreshBanks } = useApi<{
    banks: BankOption[];
    country: string;
    currency: string;
  }>(`/api/provider/payout-accounts/banks?country=${form.country}`, { enabled: showAdd });
  const banks = banksData?.banks ?? [];
  const { execute: addAccount, loading: adding } = useApiPost<any, any>(
    "/api/provider/payout-accounts"
  );
  const { execute: verifyAccount, loading: verifying } = useApiPost<
    { account_number: string; bank_code: string },
    { account_name: string; account_number: string }
  >("/api/provider/payout-accounts/verify");
  const { execute: updateAccount } = useApiMutation("patch");
  const { execute: deleteAccount } = useApiMutation("delete");
  const [verifiedName, setVerifiedName] = useState<string | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([refresh(), refreshPayoutOptions()]);
    } finally {
      setRefreshing(false);
    }
  }, [refresh, refreshPayoutOptions]);

  async function handleStripeConnect() {
    try {
      setConnectingStripe(true);
      const result = await api.post<{ url: string }>("/api/provider/stripe-connect/onboard", {});
      const url = result.data?.url;
      if (url) {
        await openUrlAfterSheetsHidden(url);
      } else {
        alertAfterSheetsHidden(pa("errorTitle"), pa("stripeConnectFailed"));
      }
    } catch {
      alertAfterSheetsHidden(pa("errorTitle"), pa("stripeConnectFailed"));
    } finally {
      setConnectingStripe(false);
    }
  }

  const activeCount = useMemo(
    () => accounts?.filter((a) => a.active).length ?? 0,
    [accounts]
  );
  const primaryAccount = useMemo(
    () => accounts?.find((a) => a.is_primary === true) ?? accounts?.[0],
    [accounts]
  );

  async function handleVerify() {
    const accountNumber = form.account_number.trim();
    const bankCode = form.bank_code.trim();
    if (accountNumber.length < 8 || accountNumber.length > 20) {
      alertAfterSheetsHidden(pa("invalidTitle"), pa("invalidAccountLength"));
      return;
    }
    if (!bankCode) {
      alertAfterSheetsHidden(pa("invalidTitle"), pa("selectBankRequired"));
      return;
    }
    setVerifyError(null);
    setVerifiedName(null);
    const { data, error } = await verifyAccount({
      account_number: accountNumber,
      bank_code: bankCode,
    });
    if (error) {
      setVerifyError(error);
      return;
    }
    if (data?.account_name) {
      setVerifiedName(data.account_name);
      setForm((p) => ({ ...p, account_name: data.account_name }));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  }

  function resetVerifyState() {
    setVerifiedName(null);
    setVerifyError(null);
  }

  const resetAddForm = useCallback(() => {
    setForm({
      country: "ZA",
      currency: getTenantDefaultCurrency(),
      account_number: "",
      bank_code: "",
      bank_name: "",
      account_name: "",
    });
    resetVerifyState();
  }, []);

  const finishAddSuccess = useCallback(async () => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setShowAdd(false);
    resetAddForm();
    await refresh();
  }, [refresh, resetAddForm]);

  function payoutAccountMatchesForm(account: PayoutAccount, accountNumberLast4: string): boolean {
    return (
      account.account_number_last4 === accountNumberLast4 &&
      account.account_name.trim().toLowerCase() === form.account_name.trim().toLowerCase()
    );
  }

  async function refreshPayoutAccountsList(): Promise<PayoutAccount[]> {
    const result = await api.get<PayoutAccount[]>("/api/provider/payout-accounts");
    return result.data ?? [];
  }

  async function handleAdd() {
    const accountNumber = form.account_number.trim();
    if (
      !accountNumber ||
      !form.bank_code.trim() ||
      !form.account_name.trim()
    ) {
      alertAfterSheetsHidden(
        pa("requiredTitle"),
        showVerifyAccountButton
          ? pa("requiredBodyVerify")
          : pa("requiredBodyManual"),
      );
      return;
    }
    if (accountNumber.length < 8 || accountNumber.length > 20 || !/^\d+$/.test(accountNumber)) {
      alertAfterSheetsHidden(pa("invalidTitle"), pa("invalidAccountDigits"));
      return;
    }
    const selectedBank = banks.find((b) => b.code === form.bank_code);
    // §payout-account-fix 2026-05: pass through the bank-provided recipient type
    // so Paystack receives the right value (e.g. "basa" for ZA). Server still
    // normalizes per country as a safety net.
    const recipientType =
      selectedBank?.type || (form.country === "ZA" ? "basa" : "nuban");
    const payload = {
      type: recipientType,
      account_number: accountNumber,
      bank_code: form.bank_code.trim(),
      account_name: form.account_name.trim(),
      currency: form.currency,
      country: form.country,
      ...(verifiedName ? { verified_account_name: verifiedName } : {}),
    };
    const accountNumberLast4 = accountNumber.slice(-4);
    const { error, errorCode } = await addAccount(payload);
    if (!error) {
      await finishAddSuccess();
      return;
    }

    const refreshedList = await refreshPayoutAccountsList();
    await refresh();
    const alreadySaved = refreshedList.some((account) =>
      payoutAccountMatchesForm(account, accountNumberLast4),
    );
    if (alreadySaved) {
      await finishAddSuccess();
      alertAfterSheetsHidden(
        pa("accountSavedTitle"),
        pa("accountSavedBody"),
      );
      return;
    }

    if (errorCode === "PAYOUT_ACCOUNT_ALREADY_EXISTS") {
      alertAfterSheetsHidden(
        pa("alreadySavedTitle"),
        error ||
          pa("alreadySavedBody"),
      );
      return;
    }

    alertAfterSheetsHidden(
      pa("couldNotSaveTitle"),
      error ||
        pa("couldNotSaveBody"),
    );
  }

  async function handleSetPrimary(account: PayoutAccount) {
    if (primaryAccount?.id === account.id) return;
    const { error } = await updateAccount(
      `/api/provider/payout-accounts/${account.id}`,
      { is_primary: true }
    );
    if (error) alertAfterSheetsHidden(pa("errorTitle"), error);
    else {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      refresh();
    }
  }

  async function handleToggleActive(account: PayoutAccount) {
    const { error } = await updateAccount(
      `/api/provider/payout-accounts/${account.id}`,
      { active: !account.active }
    );
    if (error) alertAfterSheetsHidden(pa("errorTitle"), error);
    else refresh();
  }

  function handleDelete(account: PayoutAccount) {
    const otherActiveCount =
      accounts?.filter((candidate) => candidate.id !== account.id && candidate.active).length ?? 0;
    if (primaryAccount?.id === account.id && otherActiveCount === 0) {
      alertAfterSheetsHidden(
        pa("cannotDeleteTitle"),
        pa("cannotDeleteBody")
      );
      return;
    }
    alertAfterSheetsHidden(
      pa("removeTitle"),
      pa("removeBody", { last4: account.account_number_last4 }),
      [
        { text: pa("cancel"), style: "cancel" },
        {
          text: pa("remove"),
          style: "destructive",
          onPress: async () => {
            const { error } = await deleteAccount(
              `/api/provider/payout-accounts/${account.id}`
            );
            if (error) alertAfterSheetsHidden(pa("errorTitle"), error);
            else refresh();
          },
        },
      ]
    );
  }

  function selectCountry(countryCode: string) {
    const c = SUPPORTED_COUNTRIES.find((x) => x.code === countryCode);
    setForm((p) => ({
      ...p,
      country: countryCode,
      currency: c?.currency ?? getTenantDefaultCurrency(),
      bank_code: "",
      bank_name: "",
    }));
    resetVerifyState();
    refreshBanks();
  }

  function selectBank(bank: BankOption) {
    setForm((p) => ({
      ...p,
      bank_code: bank.code,
      bank_name: bank.name,
    }));
    setShowBankPicker(false);
    resetVerifyState();
  }

  if (loading && !accounts && !accountsError && !payoutUiOptions) return <LoadingState />;
  if (accountsError && !accounts && !providerPayoutRailUsesStripeConnect(payoutRail)) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={pa("title")} showBack subtitle={pa("subtitle")} />
        <ErrorState message={accountsError} onRetry={refresh} />
      </ScreenContainer>
    );
  }

  if (payoutRail === "stripe") {
    return (
      <ScreenContainer scrollable>
        <ScreenHeader
          title={pa("stripeConnectTitle")}
          showBack
          subtitle={pa("stripeConnectSubtitle")}
        />
        <View style={twStyle("mt-4 rounded-2xl border border-gray-200 bg-white p-4")}>
          <Text style={twStyle("text-base font-semibold text-gray-900")}>
            {stripePayoutReady ? pa("stripeConnectReady") : pa("stripeConnectIncomplete")}
          </Text>
          {stripeConnect?.external_account_last4 ? (
            <Text style={twStyle("mt-2 text-sm text-gray-600")}>
              {pa("stripeConnectBankLast4", { last4: stripeConnect.external_account_last4 })}
            </Text>
          ) : null}
          {!stripePayoutReady ? (
            <View style={twStyle("mt-4")}>
              <ActionButton
                label={stripeConnect?.connect_account_id ? pa("stripeConnectContinue") : pa("stripeConnectStart")}
                onPress={() => void handleStripeConnect()}
                loading={connectingStripe}
              />
            </View>
          ) : null}
        </View>
      </ScreenContainer>
    );
  }

  return (
    <ScreenContainer scrollable={false}>
      <ScreenHeader
        title={pa("title")}
        showBack
        subtitle={pa("subtitle")}
        rightAction={
          <TouchableOpacity
            style={twStyle("h-10 w-10 items-center justify-center rounded-full bg-gray-900")}
            onPress={() => {
              setForm((p) => ({
                ...p,
                account_number: "",
                bank_code: "",
                bank_name: "",
                account_name: "",
              }));
              resetVerifyState();
              setShowAdd(true);
            }}
          >
            <Ionicons name="add" size={20} color="#fff" />
          </TouchableOpacity>
        }
      />

      {accounts && accounts.length > 0 && (
        <View style={twStyle("mb-3 flex-row")}>
          <View style={[twStyle("flex-1"), { marginEnd: 12 }]}>
            <StatCard
              title={pa("statTotal")}
              value={String(accounts.length)}
              icon="wallet-outline"
              iconColor="#6366f1"
              iconBg="bg-indigo-50"
              compact
            />
          </View>
          <View style={twStyle("flex-1")}>
            <StatCard
              title={pa("statActive")}
              value={String(activeCount)}
              icon="checkmark-circle-outline"
              iconColor="#22c55e"
              iconBg="bg-green-50"
              compact
            />
          </View>
        </View>
      )}

      {/* Primary account banner */}
      {primaryAccount && (
        <View style={twStyle("mb-3 rounded-xl border border-indigo-100 bg-indigo-50 p-3")}>
          <View style={twStyle("flex-row items-center")}>
            <Ionicons name="star" size={14} color="#6366f1" style={{ marginEnd: 8 }} />
            <Text style={twStyle("text-xs font-medium text-indigo-700")}>
              {pa("primaryBanner", {
                name: primaryAccount.account_name,
                bank: primaryAccount.bank_name ?? pa("bankFallback"),
                last4: primaryAccount.account_number_last4,
              })}
            </Text>
          </View>
        </View>
      )}

      {!accounts || accounts.length === 0 ? (
        <View style={twStyle("flex-1 items-center justify-center px-6")}>
          <View style={twStyle("mb-4 h-20 w-20 items-center justify-center rounded-full bg-indigo-50")}>
            <Ionicons name="shield-checkmark-outline" size={34} color="#6366f1" />
          </View>
          <Text style={twStyle("text-center text-lg font-bold text-gray-900")}>
            {pa("emptyTitle")}
          </Text>
          <Text style={twStyle("mt-2 text-center text-sm leading-5 text-gray-500")}>
            {showVerifyAccountButton
              ? pa("emptyBodyVerify")
              : pa("emptyBodyManual")}
          </Text>
          <TouchableOpacity
            style={twStyle("mt-6 flex-row items-center justify-center rounded-2xl bg-gray-900 px-6 py-3")}
            onPress={() => {
              setForm((p) => ({
                ...p,
                account_number: "",
                bank_code: "",
                bank_name: "",
                account_name: "",
              }));
              resetVerifyState();
              setShowAdd(true);
            }}
          >
            <Ionicons name="add-circle-outline" size={20} color="#fff" />
            <Text style={twStyle("ms-2 font-semibold text-white")}>{pa("addBankAccount")}</Text>
          </TouchableOpacity>
          <Text style={twStyle("mt-3 text-center text-xs text-gray-400")}>
            {pa("neverShownHint")}
          </Text>
        </View>
      ) : (
        <FlatList
          {...verticalFlatListPerf}
          data={accounts}
          keyExtractor={(a: PayoutAccount) => a.id}
          showsVerticalScrollIndicator={false}
          refreshing={refreshing}
          onRefresh={handleRefresh}
          contentContainerStyle={{ paddingBottom: 120 }}
          ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
          renderItem={({ item: account }: { item: PayoutAccount }) => {
            const isPrimary = primaryAccount?.id === account.id;
            return (
            // §payout-account-fix 2026-05: the row no longer doubles as a
            // "Set primary" hit area — that caused the delete trash and the
            // active toggle to also flip the primary account. Tapping anywhere
            // open the action sheet; primary, active, and delete each have an
            // explicit control.
            <View
              style={twStyle(`rounded-xl border bg-white p-4 ${
                isPrimary ? "border-indigo-200" : "border-gray-100"
              }`)}
            >
              <View style={twStyle("flex-row items-center")}>
                <View
                  style={twStyle(`h-10 w-10 items-center justify-center rounded-lg ${
                    isPrimary ? "bg-indigo-100" : "bg-gray-100"
                  }`)}
                >
                  <Ionicons
                    name="business-outline"
                    size={20}
                    color={isPrimary ? "#6366f1" : "#6b7280"}
                  />
                </View>
                <View style={twStyle("ms-3 flex-1")}>
                  <View style={twStyle("flex-row items-center flex-wrap")}>
                    <Text style={[twStyle("text-sm font-semibold text-gray-900"), { marginEnd: 8 }]}>
                      {account.account_name}
                    </Text>
                    {isPrimary && (
                      <View style={[twStyle("rounded-full bg-indigo-100 px-2 py-0.5"), { marginEnd: 8 }]}>
                        <Text style={twStyle("text-[9px] font-bold text-indigo-700")}>
                          {pa("primaryBadge")}
                        </Text>
                      </View>
                    )}
                  </View>
                  <Text style={twStyle("text-xs text-gray-500")}>
                    {pa("bankLast4", {
                      bank: account.bank_name ?? pa("bankFallback"),
                      last4: account.account_number_last4,
                    })}
                  </Text>
                </View>
                <View style={twStyle("flex-row items-center")}>
                  <View
                    style={[twStyle(`rounded-full px-2 py-0.5 ${
                      account.active ? "bg-green-50" : "bg-gray-100"
                    }`), { marginEnd: 8 }]}
                  >
                    <Text
                      style={twStyle(`text-[10px] font-medium ${
                        account.active ? "text-green-700" : "text-gray-500"
                      }`)}
                    >
                      {account.active ? pa("active") : pa("inactive")}
                    </Text>
                  </View>
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={pa("removeA11y", { name: account.account_name })}
                    onPress={() => handleDelete(account)}
                    hitSlop={{ top: 8, right: 8, bottom: 8, left: 8 }}
                  >
                    <Ionicons
                      name="trash-outline"
                      size={18}
                      color="#ef4444"
                    />
                  </TouchableOpacity>
                </View>
              </View>

              {/* Explicit action row (no longer hidden behind a row tap). */}
              <View style={[twStyle("mt-3 flex-row items-center"), { gap: 8 }]}>
                {!isPrimary && account.active && (
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={pa("setPrimaryA11y")}
                    style={twStyle(
                      "flex-1 items-center justify-center rounded-xl border border-indigo-200 bg-indigo-50 py-2"
                    )}
                    onPress={() => handleSetPrimary(account)}
                  >
                    <Text style={twStyle("text-xs font-semibold text-indigo-700")}>
                      {pa("setPrimary")}
                    </Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel={account.active ? pa("deactivateA11y") : pa("activateA11y")}
                  style={twStyle(
                    "flex-1 items-center justify-center rounded-xl border border-gray-200 bg-gray-50 py-2"
                  )}
                  onPress={() => handleToggleActive(account)}
                >
                  <Text style={twStyle("text-xs font-semibold text-gray-700")}>
                    {account.active ? pa("deactivate") : pa("activate")}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
            );
          }}
        />
      )}

      {/* Add account form */}
      <BottomSheet
        visible={showAdd}
        onClose={() => setShowAdd(false)}
        title={pa("addSheetTitle")}
      >
        <View>
          <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
            {pa("countryRequired")}
          </Text>
          <View style={twStyle("mb-3 flex-row flex-wrap")}>
            {SUPPORTED_COUNTRIES.map((c) => (
              <TouchableOpacity
                key={c.code}
                style={[twStyle(`rounded-xl border px-4 py-2.5 ${
                  form.country === c.code
                    ? "border-indigo-300 bg-indigo-50"
                    : "border-gray-200 bg-white"
                }`), { marginEnd: 8, marginBottom: 8 }]}
                onPress={() => selectCountry(c.code)}
              >
                <Text
                  style={twStyle(`text-sm font-medium ${
                    form.country === c.code ? "text-indigo-700" : "text-gray-600"
                  }`)}
                >
{pa(`country${c.code}`)}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
            {pa("bankPaystack")}
          </Text>
          <TouchableOpacity
            style={twStyle("mb-3 flex-row items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-4 py-3")}
            onPress={() => setShowBankPicker(true)}
            disabled={banksLoading}
          >
            <Text
              style={twStyle(`text-base ${
                form.bank_name ? "text-gray-900" : "text-gray-400"
              }`)}
            >
              {banksLoading
                ? pa("loadingBanks")
                : form.bank_name || pa("selectBank")}
            </Text>
            <Ionicons name="chevron-down" size={16} color="#9ca3af" />
          </TouchableOpacity>

          {showBankPicker && (
            <View style={twStyle("mb-3 max-h-48 overflow-hidden rounded-xl border border-gray-200 bg-white")}>
              {banks.length === 0 && !banksLoading ? (
                <View style={twStyle("p-4")}>
                  <Text style={twStyle("text-sm text-gray-500")}>
                    {pa("noBanks")}
                  </Text>
                </View>
              ) : (
                banks.map((bank) => (
                  <TouchableOpacity
                    key={`${bank.code}-${bank.id}`}
                    style={twStyle(`flex-row items-center justify-between border-b border-gray-50 px-4 py-3 ${
                      form.bank_code === bank.code ? "bg-indigo-50" : ""
                    }`)}
                    onPress={() => selectBank(bank)}
                  >
                    <Text style={twStyle("text-sm text-gray-900")}>{bank.name}</Text>
                    {form.bank_code === bank.code && (
                      <Ionicons name="checkmark" size={16} color="#6366f1" />
                    )}
                  </TouchableOpacity>
                ))
              )}
            </View>
          )}

          <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
            {pa("accountNumberRequired")}
          </Text>
          <TextInput
            style={twStyle("mb-2 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
            value={form.account_number}
            onChangeText={(t) => {
              setForm((p) => ({ ...p, account_number: t.replace(/\D/g, "").slice(0, 20) }));
              resetVerifyState();
            }}
            placeholder={pa("digitsOnly")}
            placeholderTextColor="#9ca3af"
            keyboardType="number-pad"
          />
          {showVerifyAccountButton ? (
            <>
              <TouchableOpacity
                style={twStyle("mb-3 flex-row items-center justify-center rounded-xl border border-indigo-200 bg-indigo-50 py-2.5")}
                onPress={handleVerify}
                disabled={
                  form.account_number.trim().length < 8 ||
                  !form.bank_code ||
                  verifying
                }
              >
                {verifying ? (
                  <Text style={twStyle("text-sm font-medium text-indigo-700")}>{pa("verifying")}</Text>
                ) : (
                  <>
                    <Ionicons name="shield-checkmark-outline" size={18} color="#6366f1" />
                    <Text style={twStyle("ms-2 text-sm font-medium text-indigo-700")}>
                      {pa("verifyOptional")}
                    </Text>
                  </>
                )}
              </TouchableOpacity>
              {verifiedName && (
                <View style={twStyle("mb-3 rounded-xl border border-green-200 bg-green-50 p-3")}>
                  <Text style={twStyle("text-xs font-medium text-green-800")}>{pa("verifiedName")}</Text>
                  <Text style={twStyle("text-sm font-medium text-green-900")}>{verifiedName}</Text>
                </View>
              )}
              {verifyError && (
                <View style={twStyle("mb-3 rounded-xl border border-amber-200 bg-amber-50 p-3")}>
                  <Text style={twStyle("text-xs font-semibold text-amber-800 mb-0.5")}>{pa("verificationUnavailable")}</Text>
                  <Text style={twStyle("text-sm text-amber-700")}>{verifyError}</Text>
                  <Text style={twStyle("text-xs text-amber-600 mt-1")}>{pa("enterNameManually")}</Text>
                </View>
              )}
            </>
          ) : null}

          <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
            {pa("accountHolderRequired")}
          </Text>
          <TextInput
            style={twStyle("mb-4 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
            value={form.account_name}
            onChangeText={(t) => {
              setForm((p) => ({ ...p, account_name: t }));
              if (verifiedName && t.trim() !== verifiedName.trim()) {
                setVerifiedName(null);
              }
            }}
            placeholder={pa("accountHolderPlaceholder")}
            placeholderTextColor="#9ca3af"
          />

          <ActionButton
            label={pa("addAccount")}
            onPress={handleAdd}
            loading={adding}
            fullWidth
          />

          <Text style={twStyle("mt-3 text-center text-xs text-gray-400")}>
            {showVerifyAccountButton
              ? pa("footerVerify")
              : pa("footerManual")}
          </Text>
        </View>
      </BottomSheet>
    </ScreenContainer>
  );
}
