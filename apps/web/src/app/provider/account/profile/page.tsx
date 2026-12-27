"use client";

import { useTranslation } from "@beautonomi/i18n";

import React, { useState, useEffect, useRef } from "react";
import { SettingsDetailLayout } from "@/components/provider/SettingsDetailLayout";
import { SectionCard } from "@/components/provider/SectionCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Camera, Loader2, MapPin } from "lucide-react";
import AddressAutocomplete from "@/components/mapbox/AddressAutocomplete";
import { LocationMapPickerDialog } from "@/components/mapbox/LocationMapPickerDialog";
import { toast } from "sonner";
import { fetcher, FetchError } from "@/lib/http/fetcher";
import { uploadAvatar, validateFileType, validateFileSize, IMAGE_CONSTRAINTS } from "@/lib/supabase/storage-client";
import LoadingTimeout from "@/components/ui/loading-timeout";
import { useRefreshAmplitudeIdentify } from "@/hooks/useAmplitude";
import { PhoneInput } from "@/components/ui/phone-input";
import { isCompleteE164 } from "@/lib/phone";
import { getSupabaseClient } from "@/lib/supabase/client";
import { OtpDigitInput } from "@/components/ui/otp-digit-input";
import {
  SUPABASE_AUTH_OTP_LENGTH,
  normalizeSupabaseAuthPhone,
  normalizeSupabaseSmsOtpToken,
  isCompleteSupabaseSmsOtp,
} from "@/lib/supabase/auth-sms-otp";
import { isMailableEmail } from "@beautonomi/utils";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface ProfileData {
  email: string;
  phone: string;
  avatar_url: string | null;
  address: {
    line1: string;
    line2?: string;
    city: string;
    state?: string;
    postal_code?: string;
    country: string;
    latitude?: number;
    longitude?: number;
  } | null;
  plan?: string;
}

export default function ProfilePage() {
  const { t } = useTranslation();
  const refreshIdentify = useRefreshAmplitudeIdentify("provider");
  const [formData, setFormData] = useState<ProfileData>({
    email: "",
    phone: "",
    avatar_url: null,
    address: null,
    plan: "",
  });
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const [mapPickerOpen, setMapPickerOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const initialContactRef = useRef({ email: "", phone: "" });
  const [emailOtpOpen, setEmailOtpOpen] = useState(false);
  const [phoneOtpOpen, setPhoneOtpOpen] = useState(false);
  const [pendingEmail, setPendingEmail] = useState("");
  const [pendingPhone, setPendingPhone] = useState("");
  const [emailOtp, setEmailOtp] = useState("");
  const [phoneOtp, setPhoneOtp] = useState("");

  useEffect(() => {
    loadProfile();
  }, []);

  const loadProfile = async () => {
    try {
      setIsLoading(true);
      const [profileResponse, subscriptionResponse] = await Promise.all([
        fetcher.get<{ data: any }>("/api/me/profile").catch(() => null),
        fetcher.get<{ data: any }>("/api/provider/subscription").catch(() => null),
      ]);
      
      const data = profileResponse?.data || {};
      
      // Get plan name from subscription, fallback to "Free" if no subscription
      let planName = "Free";
      if (subscriptionResponse?.data) {
        const subscription = subscriptionResponse.data;
        if (subscription.plan?.name) {
          planName = subscription.plan.name;
        } else if (subscription.plan_name) {
          planName = subscription.plan_name;
        }
      }
      
      setFormData({
        email: data.email || "",
        phone: data.phone || "",
        avatar_url: data.avatar_url || null,
        address: data.address ? {
          line1: data.address.line1 || "",
          line2: data.address.line2 || "",
          city: data.address.city || "",
          state: data.address.state || "",
          postal_code: data.address.postal_code || "",
          country: data.address.country || "",
        } : {
          line1: "",
          city: "",
          state: "",
          postal_code: "",
          country: "",
        },
        plan: planName,
      });
      initialContactRef.current = {
        email: data.email || "",
        phone: data.phone || "",
      };
    } catch (error) {
      console.error("Error loading profile:", error);
      toast.error(t("web.provider.pages.account/profile.failedToLoadProfile"));
    } finally {
      setIsLoading(false);
    }
  };

  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (!validateFileType(file, IMAGE_CONSTRAINTS.allowedTypes)) {
      toast.error(t("web.provider.settings.pages.gallery.invalidFileTypeOnlyJpegPng"));
      return;
    }
    
    // Check file size (2MB max for profile pictures)
    const maxSize = 2 * 1024 * 1024; // 2MB
    if (!validateFileSize(file, maxSize)) {
      toast.error(t("web.provider.pages.account/profile.fileTooLarge2mb"));
      return;
    }

    // OPTIMISTIC UPDATE: Show preview immediately
    const _previewPromise = new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const previewUrl = e.target?.result as string;
        setAvatarPreview(previewUrl);
        // Update form data immediately for instant UI feedback
        setFormData({ ...formData, avatar_url: previewUrl });
        resolve(previewUrl);
      };
      reader.onerror = () => {
        resolve("");
      };
      reader.readAsDataURL(file);
    });

    try {
      setIsUploading(true);
      
      // Get user ID
      const userResponse = await fetcher.get<{ data: { id: string } }>("/api/me/profile");
      const userId = userResponse.data?.id;

      if (!userId) {
        throw new Error(t("web.provider.pages.account/profile.userIdNotFound"));
      }

      // Compress image if needed (skip for files < 2MB)
      let fileToUpload = file;
      if (file.size >= 2 * 1024 * 1024) {
        const { compressImage } = await import("@/lib/utils/image-compression");
        const compressionResult = await compressImage(file, {
          maxWidth: 800,
          maxHeight: 800,
          quality: 0.9,
          maxSizeMB: 0.5, // Profile pictures should be small
          outputFormat: 'image/jpeg',
        });
        
        if (compressionResult.compressionRatio > 0) {
          fileToUpload = new File([compressionResult.file], file.name, {
            type: 'image/jpeg',
            lastModified: Date.now(),
          });
          toast.success(
            t("web.provider.settings.pages.gallery.compressedPercent", {
              percent: compressionResult.compressionRatio.toFixed(1),
            }),
          );
        }
      }

      // Upload avatar with timeout
      const uploadPromise = uploadAvatar(userId, fileToUpload);
      const timeoutPromise = new Promise((_, reject) => 
        setTimeout(() => reject(new Error(t("web.provider.pages.account/profile.uploadTimeout"))), 30000)
      );
      
      const result = await Promise.race([uploadPromise, timeoutPromise]) as Awaited<ReturnType<typeof uploadAvatar>>;
      const newAvatarUrl = result.publicUrl;

      // Update form data with actual URL
      setFormData({ ...formData, avatar_url: newAvatarUrl });
      setAvatarPreview(null); // Clear preview, use actual URL

      // Update profile in database in background (don't wait)
      fetcher.patch("/api/me/profile", {
        avatar_url: newAvatarUrl,
      }).then(() => {
        refreshIdentify();
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('profile-updated', { 
            detail: { avatar_url: newAvatarUrl } 
          }));
        }
      }).catch((error) => {
        console.error("Failed to save avatar to database:", error);
        toast.error(t("web.provider.pages.account/profile.uploadedButFailedToSave"));
        // Reload profile to get correct state
        loadProfile();
      });

      toast.success(t("web.provider.pages.account/profile.pictureUpdated"));

      // Reset input
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    } catch (error) {
      console.error("Error uploading avatar:", error);
      console.error("Error details:", {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      const errorMessage =
        error instanceof Error ? error.message : t("web.provider.pages.account/profile.failedToUploadPicture");
      toast.error(t("web.provider.pages.account/profile.uploadFailedDetails", { message: errorMessage }));
      // Revert optimistic update on error
      setAvatarPreview(null);
      // Reload to get original state
      loadProfile();
    } finally {
      setIsUploading(false);
    }
  };

  const handleSave = async () => {
    const trimmedPhone = formData.phone?.trim() || "";
    if (trimmedPhone && !isCompleteE164(trimmedPhone)) {
      toast.error(t("web.provider.pages.account/profile.enterValidPhone"));
      return;
    }

    const trimmedEmail = formData.email.trim();
    const initialEmail = initialContactRef.current.email.trim();
    const initialPhone = initialContactRef.current.phone.trim();
    const emailChanged =
      trimmedEmail.length > 0 && trimmedEmail.toLowerCase() !== initialEmail.toLowerCase();
    const phoneChanged =
      trimmedPhone.length > 0 && trimmedPhone !== initialPhone;

    if (emailChanged) {
      if (!isMailableEmail(trimmedEmail)) {
        toast.error(t("web.provider.pages.account/profile.enterValidEmail"));
        return;
      }
      try {
        setIsSaving(true);
        const supabase = getSupabaseClient();
        const { error } = await supabase.auth.updateUser({ email: trimmedEmail });
        if (error) throw error;
        setPendingEmail(trimmedEmail);
        setEmailOtp("");
        setEmailOtpOpen(true);
        toast.success(t("web.provider.pages.account/profile.codeSentEmail"));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t("web.provider.pages.account/profile.failedToSendCode"));
      } finally {
        setIsSaving(false);
      }
      return;
    }

    if (phoneChanged) {
      try {
        setIsSaving(true);
        const supabase = getSupabaseClient();
        const normalized = normalizeSupabaseAuthPhone(trimmedPhone);
        const { error } = await supabase.auth.updateUser({ phone: normalized });
        if (error) throw error;
        setPendingPhone(normalized);
        setPhoneOtp("");
        setPhoneOtpOpen(true);
        toast.success(t("web.provider.pages.account/profile.codeSentPhone"));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t("web.provider.pages.account/profile.failedToSendCode"));
      } finally {
        setIsSaving(false);
      }
      return;
    }

    try {
      setIsSaving(true);
      
      const addressToSend = formData.address && formData.address.line1 
        ? formData.address 
        : undefined;
      
      await fetcher.patch("/api/me/profile", {
        ...(addressToSend && { address: addressToSend }),
      });

      toast.success(t("web.provider.pages.account/profile.profileUpdated"));
      await loadProfile();
      refreshIdentify();
    } catch (error) {
      console.error("Error saving profile:", error);
      const errorMessage =
        error instanceof FetchError
          ? error.message
          : t("web.provider.pages.account/profile.failedToUpdate");
      toast.error(errorMessage);
    } finally {
      setIsSaving(false);
    }
  };

  const verifyEmailOtp = async (otpOverride?: string) => {
    const token = normalizeSupabaseSmsOtpToken(otpOverride ?? emailOtp);
    if (!pendingEmail || !isCompleteSupabaseSmsOtp(token)) return;
    try {
      setIsSaving(true);
      const supabase = getSupabaseClient();
      const { error } = await supabase.auth.verifyOtp({
        email: pendingEmail,
        token,
        type: "email_change",
      });
      if (error) throw error;
      await fetcher.post("/api/me/email/verify", { email: pendingEmail });
      setEmailOtpOpen(false);
      toast.success(t("web.provider.pages.account/profile.emailUpdated"));
      await loadProfile();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("web.provider.pages.account/profile.verificationFailed"));
    } finally {
      setIsSaving(false);
    }
  };

  const verifyPhoneOtp = async (otpOverride?: string) => {
    const token = normalizeSupabaseSmsOtpToken(otpOverride ?? phoneOtp);
    if (!pendingPhone || !isCompleteSupabaseSmsOtp(token)) return;
    try {
      setIsSaving(true);
      const supabase = getSupabaseClient();
      const { error } = await supabase.auth.verifyOtp({
        phone: pendingPhone,
        token,
        type: "phone_change",
      });
      if (error) throw error;
      await fetcher.patch("/api/me/profile", { phone: pendingPhone });
      setPhoneOtpOpen(false);
      toast.success(t("web.provider.pages.account/profile.phoneUpdated"));
      await loadProfile();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("web.provider.pages.account/profile.verificationFailed"));
    } finally {
      setIsSaving(false);
    }
  };

  // Generate initials from email or name
  const getInitials = () => {
    if (formData.email) {
      const emailParts = formData.email.split("@")[0];
      const parts = emailParts.split(/[._-]/);
      if (parts.length >= 2) {
        return (parts[0][0] + parts[1][0]).toUpperCase();
      }
      return emailParts.substring(0, 2).toUpperCase();
    }
    return "U";
  };

  if (isLoading) {
    return (
      <SettingsDetailLayout
        title={t("web.provider.breadcrumb.profile")}
        subtitle={t("web.provider.pages.account/profile.managePersonalInfo")}
      >
        <LoadingTimeout loadingMessage={t("web.provider.pages.account/profile.loadingProfile")} />
      </SettingsDetailLayout>
    );
  }

  return (
    <SettingsDetailLayout
      title={t("web.provider.breadcrumb.profile")}
      subtitle={t("web.provider.pages.account/profile.managePersonalInfo")}
      onSave={handleSave}
      saveDisabled={isSaving}
      isSaving={isSaving}
    >
      {/* Profile Picture */}
      <SectionCard title={t("web.provider.pages.account/profile.profilePicture")}>
        <div className="flex items-center gap-6">
          <Avatar className="w-24 h-24">
            <AvatarImage 
              src={avatarPreview || formData.avatar_url || ""} 
              alt={t("web.provider.pages.account/profile.profileAlt")} 
              onError={(_e) => {
                console.error("Failed to load avatar:", avatarPreview || formData.avatar_url);
                // Don't set a fallback src, let AvatarFallback handle it
              }}
            />
            <AvatarFallback className="bg-primary/10 text-primary text-2xl">
              {getInitials()}
            </AvatarFallback>
          </Avatar>
          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/jpg,image/png,image/webp,image/gif,image/heic,image/heif,.heic,.heif"
              onChange={handleFileSelect}
              className="hidden"
            />
            <Button 
              variant="outline" 
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading}
            >
              {isUploading ? (
                <>
                  <Loader2 className="w-4 h-4 me-2 animate-spin" />
                  {t("web.provider.settings.pages.gallery.uploading")}
                </>
              ) : (
                <>
                  <Camera className="w-4 h-4 me-2" />
                  {t("web.provider.pages.account/profile.uploadPhoto")}
                </>
              )}
            </Button>
            <p className="text-xs text-gray-500 mt-2">{t("web.provider.pages.account/profile.jpgPngGifMax")}</p>
          </div>
        </div>
      </SectionCard>

      {/* Personal Info */}
      <SectionCard title={t("web.provider.pages.account/profile.personalInformation")}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <Label htmlFor="email">{t("web.provider.common.email")}</Label>
            <Input
              id="email"
              type="email"
              value={formData.email}
              onChange={(e) => setFormData({ ...formData, email: e.target.value })}
            />
          </div>
          <div>
            <PhoneInput
              inputId="provider-account-profile-phone"
              label={t("web.provider.common.phone")}
              value={formData.phone}
              onChange={(e164) => setFormData({ ...formData, phone: e164 })}
              placeholder={t("web.provider.settings.pages.locations.phoneNumber")}
            />
          </div>
        </div>
      </SectionCard>

      {/* Address */}
      <SectionCard title={t("web.provider.pages.account/profile.address")}>
        <div className="space-y-4">
          <div>
            <Label htmlFor="provider-profile-address">{t("web.provider.pages.account/profile.address")}</Label>
            <AddressAutocomplete
              inputId="provider-profile-address"
              value={formData.address?.line1 || ""}
              onChange={(addr) => {
                setFormData({
                  ...formData,
                  address: {
                    line1: addr.address_line1 || "",
                    city: addr.city || formData.address?.city || "",
                    state: addr.state || formData.address?.state || "",
                    postal_code: addr.postal_code || formData.address?.postal_code || "",
                    country: addr.country || formData.address?.country || "",
                    latitude: addr.latitude,
                    longitude: addr.longitude,
                  } as any,
                });
              }}
              onInputChange={(val) => {
                setFormData({
                  ...formData,
                  address: {
                    ...formData.address,
                    line1: val,
                    city: formData.address?.city || "",
                    state: formData.address?.state || "",
                    postal_code: formData.address?.postal_code || "",
                    country: formData.address?.country || "",
                  } as any,
                });
              }}
              placeholder={t("web.provider.pages.account/profile.startTypingAddress")}
              country={formData.address?.country?.length === 2 ? formData.address.country : "ZA"}
            />
            <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => setMapPickerOpen(true)}>
              <MapPin className="w-4 h-4 me-2" />
              {t("web.provider.pages.account/profile.dropPinOnMap")}
            </Button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <Label htmlFor="country">{t("web.provider.pages.account/profile.country")}</Label>
              <Input
                id="country"
                value={formData.address?.country || ""}
                onChange={(e) => setFormData({ 
                  ...formData, 
                  address: { 
                    ...formData.address, 
                    country: e.target.value,
                    line1: formData.address?.line1 || "",
                    city: formData.address?.city || "",
                    state: formData.address?.state || "",
                    postal_code: formData.address?.postal_code || "",
                  } as any
                })}
              />
            </div>
            <div>
              <Label htmlFor="state">{t("web.provider.pages.account/profile.stateProvince")}</Label>
              <Input
                id="state"
                value={formData.address?.state || ""}
                onChange={(e) => setFormData({ 
                  ...formData, 
                  address: { 
                    ...formData.address, 
                    state: e.target.value,
                    line1: formData.address?.line1 || "",
                    city: formData.address?.city || "",
                    postal_code: formData.address?.postal_code || "",
                    country: formData.address?.country || "",
                  } as any
                })}
              />
            </div>
            <div>
              <Label htmlFor="city">{t("web.provider.pages.account/profile.city")}</Label>
              <Input
                id="city"
                value={formData.address?.city || ""}
                onChange={(e) => setFormData({ 
                  ...formData, 
                  address: { 
                    ...formData.address, 
                    city: e.target.value,
                    line1: formData.address?.line1 || "",
                    state: formData.address?.state || "",
                    postal_code: formData.address?.postal_code || "",
                    country: formData.address?.country || "",
                  } as any
                })}
              />
            </div>
            <div>
              <Label htmlFor="zipcode">{t("web.provider.pages.account/profile.zipPostalCode")}</Label>
              <Input
                id="zipcode"
                value={formData.address?.postal_code || ""}
                onChange={(e) => setFormData({ 
                  ...formData, 
                  address: { 
                    ...formData.address, 
                    postal_code: e.target.value,
                    line1: formData.address?.line1 || "",
                    city: formData.address?.city || "",
                    state: formData.address?.state || "",
                    country: formData.address?.country || "",
                  } as any
                })}
              />
            </div>
          </div>
        </div>
      </SectionCard>

      {/* Plan */}
      <SectionCard title={t("web.provider.pages.account/profile.plan")}>
        <div>
          <Label htmlFor="plan">{t("web.provider.pages.account/profile.currentPlan")}</Label>
          <Input
            id="plan"
            value={formData.plan || t("web.provider.pages.account/profile.free")}
            readOnly
            className="bg-gray-50"
          />
          <div className="flex items-center gap-2 mt-2">
            <p className="text-xs text-gray-500">{t("web.provider.pages.account/profile.managePlanUnderSubscription")}</p>
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0 text-xs text-primary"
              onClick={() => window.location.assign("/provider/subscription")}
            >
              {t("web.provider.pages.account/profile.viewPlans")}
            </Button>
          </div>
        </div>
      </SectionCard>
      <LocationMapPickerDialog
        open={mapPickerOpen}
        onOpenChange={setMapPickerOpen}
        initialLatitude={formData.address?.latitude}
        initialLongitude={formData.address?.longitude}
        onLocationPicked={(loc) => {
          setFormData({
            ...formData,
            address: {
              ...formData.address,
              line1: loc.address_line1 || formData.address?.line1 || "",
              city: loc.city || formData.address?.city || "",
              state: loc.state || formData.address?.state || "",
              postal_code: loc.postal_code || formData.address?.postal_code || "",
              country: loc.country || formData.address?.country || "",
              latitude: loc.latitude,
              longitude: loc.longitude,
            } as any,
          });
        }}
      />
      <Dialog open={emailOtpOpen} onOpenChange={setEmailOtpOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("web.provider.pages.account/profile.verifyEmail")}</DialogTitle>
            <DialogDescription>
              {t("web.provider.pages.account/profile.enterCodeSentTo", { count: SUPABASE_AUTH_OTP_LENGTH, target: pendingEmail })}
            </DialogDescription>
          </DialogHeader>
          <OtpDigitInput
            length={SUPABASE_AUTH_OTP_LENGTH}
            value={emailOtp}
            onChange={setEmailOtp}
            onComplete={(code) => {
              setEmailOtp(code);
              void verifyEmailOtp(code);
            }}
            disabled={isSaving}
            autoFocus
            label={t("web.provider.pages.account/profile.emailVerificationCode")}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setEmailOtpOpen(false)}>{t("web.provider.common.cancel")}</Button>
            <Button onClick={() => void verifyEmailOtp()} disabled={isSaving}>{t("web.provider.pages.account/profile.verifyAndSave")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={phoneOtpOpen} onOpenChange={setPhoneOtpOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("web.provider.pages.account/profile.verifyPhone")}</DialogTitle>
            <DialogDescription>
              {t("web.provider.pages.account/profile.enterCodeSentTo", { count: SUPABASE_AUTH_OTP_LENGTH, target: pendingPhone })}
            </DialogDescription>
          </DialogHeader>
          <OtpDigitInput
            length={SUPABASE_AUTH_OTP_LENGTH}
            value={phoneOtp}
            onChange={setPhoneOtp}
            onComplete={(code) => {
              setPhoneOtp(code);
              void verifyPhoneOtp(code);
            }}
            disabled={isSaving}
            autoFocus
            label={t("web.provider.pages.account/profile.phoneVerificationCode")}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setPhoneOtpOpen(false)}>{t("web.provider.common.cancel")}</Button>
            <Button onClick={() => void verifyPhoneOtp()} disabled={isSaving}>{t("web.provider.pages.account/profile.verifyAndSave")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsDetailLayout>
  );
}
