import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  FlatList,
  ActivityIndicator,
  Alert,
  RefreshControl,
  TextInput,
  StyleSheet,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import Svg, { Circle } from "react-native-svg";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useRestorableScreenOverlay } from "@/hooks/useRestorableScreenOverlay";
import { alertAfterSheetsHidden, navigateAfterSheetHidden } from "@/lib/after-modal-settled";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ExpoVideoPreview } from "@/components/ExpoVideoPreview";
import * as Haptics from "expo-haptics";
import { useApi, useApiMutation } from "@/hooks/useApi";
import { useResponsive } from "@/hooks/useResponsive";
import { api } from "@/lib/api-client";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadingState } from "@/components/ui/LoadingState";
import { ErrorState } from "@/components/ui/ErrorState";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { ActionButton } from "@/components/ui/ActionButton";
import { twStyle } from "@/lib/twStyle";
import { appendUploadFile } from "@/lib/form-data-file";
import { localUriSizeBytes, putLocalUriToSignedUrl } from "@/lib/explore-upload-uri";
import { ensureJpegIfHeic } from "@/lib/prepare-image-upload";
import { Image, type ImageStyle as ExpoImageStyle } from "expo-image";
import { getWebProviderBaseUrl } from "@/lib/web-url";
import { pushInAppBrowser } from "@/lib/in-app-web";
import { tabScreenScrollBottomPadding } from "@/constants/layout";
import { useTranslation } from "@beautonomi/i18n";
import { ContentReportSheet, type ContentReportTargetType } from "@/components/safety/ContentReportSheet";
import { ExploreSlideOverlayComposer } from "@/components/explore/ExploreSlideOverlayComposer";
import {
  ExploreVideoTrimEditor,
  type ExploreVideoTrimResult,
} from "@/components/explore/ExploreVideoTrimEditor";
import { ExploreCameraCaptureSheet } from "@/components/explore/ExploreCameraCaptureSheet";
import { ExplorePostProviderStatusChip } from "@/components/explore/ExplorePostProviderStatusChip";
import { useExploreMediaFlow } from "@/features/explore/useExploreMediaFlow";
import { libraryTrimQueueLabel, resolveTrimEditorStep } from "@/features/explore/exploreMediaFlow";
import type { MediaFlowCommit } from "@/features/explore/exploreMediaFlow";
import {
  type PickedAsset,
  isVideoAsset,
} from "@/lib/explore-picked-asset";
import { exploreFrameForAsset, exploreFrameFromMediaMetaRow } from "@/lib/explore-frame-dimensions";
import { computeExploreOverlayStageSize } from "@/lib/explore-overlay-preview";
import type { ExploreUploadCaps } from "@/lib/explore-picked-asset";
import {
  ExploreSoundPicker,
  type ExploreSoundPickerItem,
  type ExploreSoundPickerLabels,
} from "@/components/explore/ExploreSoundPicker";
import { trimWindowDurationMs } from "@/lib/explore-video-trim";
import { useSocialCapability, useSafetySettings } from "@/hooks/useSafetySettings";
import { useUserBlocks } from "@/hooks/useUserBlocks";
import { useAuth } from "@/providers/AuthProvider";

type SlideTextOverlay = {
  text: string;
  x: number;
  y: number;
  font_size: number;
  color: string;
  align: "center";
};

interface ExplorePost {
  id: string;
  provider_id: string;
  provider: { business_name: string; slug: string };
  caption: string | null;
  media_urls: string[];
  display_url?: string | null;
  status: "draft" | "published";
  published_at: string;
  like_count: number;
  comment_count?: number;
  view_count?: number;
  primary_category_id?: string | null;
  tags?: string[];
  offering_id?: string | null;
  offering?: { id: string; name: string; price?: number; duration_minutes?: number } | null;
  created_at: string;
  updated_at: string;
  is_hidden?: boolean;
  moderation_notes?: string | null;
  media_meta?: Array<{
    kind?: string;
    text_overlays?: SlideTextOverlay[];
    status?: string;
    playback_path?: string | null;
    error_code?: string | null;
  }>;
}

interface GlobalCategory {
  id: string;
  slug: string;
  name: string;
}

interface ExploreComment {
  id: string;
  post_id: string;
  user_id: string;
  author: { id: string; full_name: string | null; avatar_url: string | null };
  body: string;
  created_at: string;
}

type MinePostsResponse = ExplorePost[] | {
  posts?: ExplorePost[];
  data?: ExplorePost[];
  pagination?: { has_more?: boolean };
  total?: number;
};

function prependMinePost(
  current: MinePostsResponse | null | undefined,
  post: ExplorePost,
): MinePostsResponse {
  const without = (list: ExplorePost[]) => [post, ...list.filter((row) => row.id !== post.id)];
  if (Array.isArray(current)) return without(current);
  if (current && Array.isArray(current.posts)) {
    const already = current.posts.some((row) => row.id === post.id);
    return {
      ...current,
      posts: without(current.posts),
      total: typeof current.total === "number" ? current.total + (already ? 0 : 1) : current.total,
    };
  }
  if (current && Array.isArray(current.data)) {
    return { ...current, data: without(current.data) };
  }
  return { posts: [post], total: 1 };
}

function withAssetTrim(asset: PickedAsset, slot: UploadSlotResult): UploadSlotResult {
  if (slot.kind !== "video" && !isVideoAsset(asset)) return slot;
  const sourceDurationMs =
    asset.source_duration_ms != null && asset.source_duration_ms > 0
      ? asset.source_duration_ms
      : slot.source_duration_ms;
  const segmentMs =
    asset.duration_ms != null && asset.duration_ms > 0
      ? asset.duration_ms
      : asset.trim_start_ms != null && asset.trim_end_ms != null
        ? trimWindowDurationMs({
            trim_start_ms: asset.trim_start_ms,
            trim_end_ms: asset.trim_end_ms,
          })
        : slot.duration_ms ?? sourceDurationMs;
  return {
    ...slot,
    kind: "video",
    duration_ms: segmentMs,
    source_duration_ms: sourceDurationMs,
    trim_start_ms: asset.trim_start_ms ?? slot.trim_start_ms ?? 0,
    trim_end_ms: asset.trim_end_ms ?? slot.trim_end_ms ?? segmentMs,
  };
}

type ProviderPermissionsResponse = {
  permissions?: {
    create_explore_posts?: boolean;
  };
};

function formatDateSafe(value: unknown): string {
  if (typeof value !== "string" || !value) return "—";
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return "—";
  return parsed.toLocaleDateString();
}

function isVideoUrl(url: string): boolean {
  const lower = url.toLowerCase().split("?")[0].split("#")[0];
  return lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov") || lower.endsWith(".m4v");
}

type UploadSlotResult = {
  path?: string;
  display_path?: string;
  width?: number;
  height?: number;
  kind: "image" | "video";
  duration_ms?: number;
  source_duration_ms?: number;
  trim_start_ms?: number;
  trim_end_ms?: number;
  error?: string;
};

async function uploadExploreMediaAsset(asset: PickedAsset, index: number): Promise<UploadSlotResult> {
  const video = isVideoAsset(asset);
  const prepared = video
    ? {
        uri: asset.uri,
        mimeType: asset.mimeType ?? "video/mp4",
        fileName: asset.fileName ?? `video-${index}.mp4`,
      }
    : await ensureJpegIfHeic({
        uri: asset.uri,
        mimeType: asset.mimeType ?? "image/jpeg",
        fileName: asset.fileName ?? `image-${index}.jpg`,
      });
  const fallbackName = prepared.fileName;
  const safeType = prepared.mimeType;
  const uploadUri = prepared.uri;
  let sizeBytes = asset.fileSize ?? 0;
  if (sizeBytes <= 0 || uploadUri !== asset.uri) {
    const probed = await localUriSizeBytes(uploadUri);
    if (probed != null) sizeBytes = probed;
  }

  if (video) {
    const capsRes = await api.fetch<{ max_duration_ms?: number; max_video_bytes?: number }>(
      "/api/explore/upload",
      { method: "GET" },
    );
    const maxVideoBytes = capsRes.data?.max_video_bytes;
    if (maxVideoBytes != null && sizeBytes > maxVideoBytes) {
      return { kind: "video", error: "Video file is too large" };
    }
    const maxDurationMs = capsRes.data?.max_duration_ms ?? 60_000;
    const sourceDurationMs =
      asset.source_duration_ms != null && asset.source_duration_ms > 0
        ? asset.source_duration_ms
        : maxDurationMs;
    const segmentMs =
      asset.duration_ms != null && asset.duration_ms > 0
        ? asset.duration_ms
        : asset.trim_start_ms != null && asset.trim_end_ms != null
          ? trimWindowDurationMs({
              trim_start_ms: asset.trim_start_ms,
              trim_end_ms: asset.trim_end_ms,
            })
          : Math.min(sourceDurationMs, maxDurationMs);
    const slotRes = await api.fetch<{ path: string; signed_url?: string | null }>("/api/explore/upload", {
      method: "POST",
      body: {
        kind: "video",
        size_bytes: sizeBytes || undefined,
        mime_type: safeType,
        duration_ms: sourceDurationMs,
      },
    });
    if (slotRes.error || !slotRes.data?.path || !slotRes.data.signed_url) {
      return { kind: "video", error: slotRes.error?.message ?? "Upload failed" };
    }
    const ok = await putLocalUriToSignedUrl(uploadUri, slotRes.data.signed_url, safeType);
    if (!ok) return { kind: "video", error: "Video upload failed" };
    let display_path: string | undefined;
    let width: number | undefined;
    let height: number | undefined;
    if (asset.poster_uri) {
      const posterSize = await localUriSizeBytes(asset.poster_uri);
      if (posterSize && posterSize > 0) {
        const posterSlot = await api.fetch<{ path: string; signed_url?: string | null }>(
          "/api/explore/upload",
          {
            method: "POST",
            body: { kind: "image", size_bytes: posterSize, mime_type: "image/jpeg" },
          },
        );
        if (!posterSlot.error && posterSlot.data?.path && posterSlot.data.signed_url) {
          const posterOk = await putLocalUriToSignedUrl(
            asset.poster_uri,
            posterSlot.data.signed_url,
            "image/jpeg",
          );
          if (posterOk) {
            display_path = posterSlot.data.path;
            width = asset.poster_width;
            height = asset.poster_height;
          }
        }
      }
    }
    return {
      path: slotRes.data.path,
      display_path,
      width,
      height,
      kind: "video",
      duration_ms: segmentMs,
      source_duration_ms: sourceDurationMs,
      trim_start_ms: asset.trim_start_ms ?? 0,
      trim_end_ms: asset.trim_end_ms ?? segmentMs,
    };
  }

  const capsRes = await api.fetch<{
    max_image_bytes?: number;
    max_multipart_image_bytes?: number;
  }>("/api/explore/upload", { method: "GET" });
  const maxMultipart =
    capsRes.data?.max_multipart_image_bytes ?? Math.floor(4.5 * 1024 * 1024);
  const maxImage = capsRes.data?.max_image_bytes ?? 15 * 1024 * 1024;

  if (sizeBytes <= 0) {
    return { kind: "image", error: "Could not read photo size" };
  }

  if (sizeBytes > maxImage) {
    return { kind: "image", error: "Image file is too large" };
  }

  if (sizeBytes > maxMultipart) {
    const slotRes = await api.fetch<{ path: string; signed_url?: string | null }>("/api/explore/upload", {
      method: "POST",
      body: {
        kind: "image",
        size_bytes: sizeBytes,
        mime_type: safeType,
      },
    });
    if (slotRes.error || !slotRes.data?.path || !slotRes.data.signed_url) {
      return { kind: "image", error: slotRes.error?.message ?? "Upload failed" };
    }
    const ok = await putLocalUriToSignedUrl(uploadUri, slotRes.data.signed_url, safeType);
    if (!ok) return { kind: "image", error: "Image upload failed" };
    const fin = await api.fetch<{ path: string; display_path: string; width: number; height: number }>(
      "/api/explore/upload/finalize",
      {
        method: "POST",
        body: { path: slotRes.data.path },
      },
    );
    if (fin.error || !fin.data?.path || !fin.data.display_path) {
      return { kind: "image", error: fin.error?.message ?? "Finalize failed" };
    }
    return {
      path: fin.data.path,
      display_path: fin.data.display_path,
      width: fin.data.width,
      height: fin.data.height,
      kind: "image",
    };
  }

  const formData = new FormData();
  await appendUploadFile(formData, "file", {
    uri: uploadUri,
    type: safeType,
    name: fallbackName,
  });
  const res = await api.fetch<{ path: string; display_path?: string; width?: number; height?: number }>(
    "/api/explore/upload",
    { method: "POST", body: formData },
  );
  if (res.error || !res.data?.path || !res.data.display_path) {
    return { kind: "image", error: res.error?.message ?? "Upload failed" };
  }
  return {
    path: res.data.path,
    display_path: res.data.display_path,
    width: res.data.width,
    height: res.data.height,
    kind: "image",
  };
}

function mediaMetaFromUploads(slots: UploadSlotResult[]) {
  return slots.map((s) => ({
    kind: s.kind,
    display_path: s.display_path ?? null,
    width: s.width ?? null,
    height: s.height ?? null,
    ...(s.kind === "video"
      ? {
          duration_ms: s.duration_ms ?? null,
          source_duration_ms: s.source_duration_ms ?? null,
          trim_start_ms: s.trim_start_ms ?? null,
          trim_end_ms: s.trim_end_ms ?? null,
        }
      : {}),
  }));
}

const MAX_TEXT_OVERLAYS_PER_SLIDE = 8;

function overlayFromDraft(text: string): SlideTextOverlay | null {
  const trimmed = text.trim().slice(0, 80);
  if (!trimmed) return null;
  return { text: trimmed, x: 0.5, y: 0.5, font_size: 0.06, color: "#FFFFFF", align: "center" };
}

/**
 * Typing into the caption field: with no active layer the first characters create one at the
 * frame center; with an active layer the text replaces that layer's text. Blank layers stay in
 * state (position kept while the field is cleared) and are dropped before save.
 */
function applyOverlayDraftText(
  prev: Record<number, SlideTextOverlay[]>,
  slideIndex: number,
  activeLayerIndex: number,
  text: string,
): { next: Record<number, SlideTextOverlay[]>; activeLayerIndex: number } {
  const trimmed = text.trim().slice(0, 80);
  const cur = prev[slideIndex] ?? [];
  if (activeLayerIndex >= 0 && activeLayerIndex < cur.length) {
    return {
      next: { ...prev, [slideIndex]: cur.map((l, i) => (i === activeLayerIndex ? { ...l, text: trimmed } : l)) },
      activeLayerIndex,
    };
  }
  const layer = overlayFromDraft(trimmed);
  if (!layer || cur.length >= MAX_TEXT_OVERLAYS_PER_SLIDE) return { next: prev, activeLayerIndex: -1 };
  return { next: { ...prev, [slideIndex]: [...cur, layer] }, activeLayerIndex: cur.length };
}

function visibleOverlayCount(layers: SlideTextOverlay[] | undefined): number {
  return (layers ?? []).filter((l) => l.text.trim().length > 0).length;
}

function applySlideOverlaysToMediaMeta<T extends Record<string, unknown>>(
  base: T[],
  overlaysByIndex: Record<number, SlideTextOverlay[]>,
): Array<T & { text_overlays?: SlideTextOverlay[] }> {
  return base.map((m, i) => {
    // Server rejects every layer on a slide if one has empty text.
    const layers = overlaysByIndex[i]?.filter((l) => l.text.trim().length > 0);
    if (layers?.length) return { ...m, text_overlays: layers };
    // PATCH merges slide meta onto the stored row; an explicit [] is what clears old captions.
    if ("text_overlays" in m) return { ...m, text_overlays: [] };
    return m;
  });
}

function overlaysFromPostMeta(meta: unknown[] | undefined): Record<number, SlideTextOverlay[]> {
  const map: Record<number, SlideTextOverlay[]> = {};
  if (!Array.isArray(meta)) return map;
  meta.forEach((row, i) => {
    const layers = (row as { text_overlays?: SlideTextOverlay[] })?.text_overlays;
    if (layers?.length) map[i] = layers;
  });
  return map;
}

function reindexSlideOverlaysAfterRemove(
  prev: Record<number, SlideTextOverlay[]>,
  removedIndex: number,
): Record<number, SlideTextOverlay[]> {
  const next: Record<number, SlideTextOverlay[]> = {};
  for (const key of Object.keys(prev)) {
    const i = Number(key);
    if (Number.isNaN(i) || i === removedIndex) continue;
    next[i > removedIndex ? i - 1 : i] = prev[i]!;
  }
  return next;
}

/** Arc showing the kept clip (trim start → end) around a library video preview. */
function LibraryClipRing({
  size,
  trimStartMs,
  trimEndMs,
  sourceMs,
}: {
  size: number;
  trimStartMs?: number;
  trimEndMs?: number;
  sourceMs?: number;
}) {
  const { t } = useTranslation();
  const stroke = Math.max(2, Math.round(size * 0.045));
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const source = sourceMs && sourceMs > 0 ? sourceMs : trimEndMs && trimEndMs > 0 ? trimEndMs : 1;
  const start = Math.min(1, Math.max(0, (trimStartMs ?? 0) / source));
  const end = Math.min(1, Math.max(start, (trimEndMs ?? source) / source));
  const visible = Math.max(c * (end - start), stroke);
  return (
    <Svg
      width={size}
      height={size}
      style={StyleSheet.absoluteFill}
      pointerEvents="none"
      accessibilityLabel={t("provider.mobile.screens.explorePosts.clipWindowA11y")}
    >
      <Circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(255,255,255,0.35)" strokeWidth={stroke} fill="none" />
      <Circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke="#ffffff"
        strokeWidth={stroke}
        fill="none"
        strokeDasharray={`${visible} ${c}`}
        strokeDashoffset={-c * start}
        strokeLinecap="round"
        rotation="-90"
        origin={`${size / 2}, ${size / 2}`}
      />
    </Svg>
  );
}

/** Local file preview for create/edit strips — uses expo-video for video, expo-image for photos. */
function LocalMediaPreview({
  asset,
  size = 80,
  width,
  height,
  composerStage,
  onDecodedPhotoSize,
}: {
  asset: PickedAsset;
  size?: number;
  width?: number;
  height?: number;
  composerStage?: boolean;
  onDecodedPhotoSize?: (size: { width: number; height: number }) => void;
}) {
  const { t } = useTranslation();
  const [imageFailed, setImageFailed] = useState(false);
  const w = width ?? size;
  const h = height ?? size;
  const video = isVideoAsset(asset);
  const contentFit = composerStage ? "contain" : "cover";
  if (video) {
    return (
      <View style={{ width: w, height: h, backgroundColor: "#111" }}>
        <ExpoVideoPreview
          uri={asset.uri}
          style={StyleSheet.absoluteFill}
          contentFit={contentFit}
          paused
          muted
          startAtMs={asset.trim_start_ms}
        />
        {!composerStage ? (
          <>
            <View style={StyleSheet.absoluteFill} pointerEvents="none">
              <View
                style={[
                  StyleSheet.absoluteFill,
                  { alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.25)" },
                ]}
              >
                <Ionicons name="play-circle" size={Math.round(Math.min(w, h) * 0.42)} color="rgba(255,255,255,0.95)" />
              </View>
            </View>
            <LibraryClipRing
              size={Math.min(w, h)}
              trimStartMs={asset.trim_start_ms}
              trimEndMs={asset.trim_end_ms}
              sourceMs={asset.source_duration_ms}
            />
          </>
        ) : null}
      </View>
    );
  }
  if (imageFailed) {
    return (
      <View
        style={{
          width: w,
          height: h,
          backgroundColor: "#e5e7eb",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Ionicons name="image-outline" size={Math.round(Math.min(w, h) * 0.35)} color="#9ca3af" />
      </View>
    );
  }
  return (
    <Image
      source={{ uri: asset.uri }}
      style={{ width: w, height: h, backgroundColor: composerStage ? "#111" : "#f3f4f6" } as ExpoImageStyle}
      contentFit={contentFit}
      transition={200}
      recyclingKey={asset.uri}
      accessibilityLabel={t("provider.mobile.screens.explorePosts.selectedPhotoPreviewA11y")}
      onError={() => setImageFailed(true)}
      onLoad={(e) => {
        const sw = e.source.width;
        const sh = e.source.height;
        if (composerStage && sw > 0 && sh > 0) {
          onDecodedPhotoSize?.({ width: sw, height: sh });
        }
      }}
    />
  );
}

function formatPublishedLine(
  post: ExplorePost,
  translate: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (post.status !== "published") return translate("draftNotOnExplore");
  if (typeof post.published_at === "string" && post.published_at) {
    try {
      const d = new Date(post.published_at);
      if (Number.isFinite(d.getTime())) {
        return translate("publishedAt", {
          when: d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
        });
      }
    } catch {
      /* ignore */
    }
  }
  return translate("published");
}

function explorePublicBase(): string {
  return getWebProviderBaseUrl().replace(/\/$/, "");
}

/** Square media preview for feed cards — video shows native preview via expo-video. */
function ExploreFeedMediaThumb({
  uri,
  height,
}: {
  uri: string;
  height: number;
}) {
  const { t } = useTranslation();
  const video = isVideoUrl(uri);
  if (!video) {
    return (
      <Image
        source={{ uri }}
        style={{ width: "100%", height, borderRadius: 0 } as ExpoImageStyle}
        contentFit="cover"
        accessibilityLabel={t("provider.mobile.screens.explorePosts.postImageA11y")}
      />
    );
  }
  return (
    <View style={{ width: "100%", height, backgroundColor: "#111" }}>
      <ExpoVideoPreview
        uri={uri}
        style={StyleSheet.absoluteFill}
        contentFit="cover"
        paused
        muted
      />
      <View style={StyleSheet.absoluteFill} pointerEvents="none">
        <View style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.25)" }]}>
          <Ionicons name="play-circle" size={52} color="rgba(255,255,255,0.95)" />
        </View>
      </View>
    </View>
  );
}

export default function ExplorePostsScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, isTablet, screenPadding } = useResponsive();
  /** BottomSheet content uses paddingHorizontal: 20 — carousel must match or nested horizontal ScrollView gets zero height. */
  const exploreDetailSheetPadding = 20;
  const exploreDetailMediaWidth = Math.max(
    280,
    windowWidth - exploreDetailSheetPadding * 2,
  );
  /** Instagram-style grid: 3 on phone, 4 on tablet; thin gutters.
   *  ScreenContainer applies paddingHorizontal: screenPadding so we subtract
   *  both sides here — otherwise on tablet the 4th column overflows and clips. */
  const exploreGridGap = 2;
  const exploreGridColumns = isTablet ? 4 : 3;
  const exploreGridCellSize =
    (windowWidth - screenPadding * 2 - exploreGridGap * (exploreGridColumns - 1)) / exploreGridColumns;
  const overlayStageMaxWidth = Math.min(windowWidth - 56, 360);
  const overlayStageMaxHeight = 480;
  const params = useLocalSearchParams<{
    create?: string;
    offeringId?: string;
    caption?: string;
    addToGallery?: string;
    bookingId?: string;
    returnTo?: string;
    step?: string;
    openPostId?: string;
    openPostMode?: string;
  }>();
  const [refreshing, setRefreshing] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedAssets, setSelectedAssets] = useState<PickedAsset[]>([]);
  const [soundId, setSoundId] = useState<string | null>(null);
  const [editSoundId, setEditSoundId] = useState<string | null>(null);
  const [providerSounds, setProviderSounds] = useState<ExploreSoundPickerItem[]>([]);
  const [soundCatalogEnabled, setSoundCatalogEnabled] = useState(false);
  const hasVideoInSelection = selectedAssets.some((a) => isVideoAsset(a));
  /** Customer full-screen player + sound bed require video as first slide. */
  const hasVideoFirstForSound = Boolean(selectedAssets[0] && isVideoAsset(selectedAssets[0]));
  const [caption, setCaption] = useState("");
  const [submittingMode, setSubmittingMode] = useState<"publish" | "draft" | null>(null);
  const [primaryCategorySlug, setPrimaryCategorySlug] = useState<string | null>(null);
  const [offeringId, setOfferingId] = useState<string | null>(null);
  const [alsoAddToGallery, setAlsoAddToGallery] = useState(true);
  const [preseedBookingId, setPreseedBookingId] = useState<string | null>(null);
  const [tagInput, setTagInput] = useState("");
  const [uploading, setUploading] = useState(false);
  const [overlaySlideIndex, setOverlaySlideIndex] = useState(0);
  const [overlayDraft, setOverlayDraft] = useState("");
  const [slideOverlays, setSlideOverlays] = useState<Record<number, SlideTextOverlay[]>>({});
  const [editOverlaySlideIndex, setEditOverlaySlideIndex] = useState(0);
  const [editOverlayDraft, setEditOverlayDraft] = useState("");
  const [editSlideOverlays, setEditSlideOverlays] = useState<Record<number, SlideTextOverlay[]>>({});
  const [photoDecodedByUri, setPhotoDecodedByUri] = useState<Record<string, { width: number; height: number }>>({});
  const [editPhotoDecodedByUri, setEditPhotoDecodedByUri] = useState<
    Record<string, { width: number; height: number }>
  >({});
  const [overlayCaptionScrollLock, setOverlayCaptionScrollLock] = useState(false);
  const [editOverlayCaptionScrollLock, setEditOverlayCaptionScrollLock] = useState(false);
  /** -1: next typing creates a new caption layer. */
  const [overlayActiveLayerIndex, setOverlayActiveLayerIndex] = useState(-1);
  const [editOverlayActiveLayerIndex, setEditOverlayActiveLayerIndex] = useState(-1);

  const [categories, setCategories] = useState<GlobalCategory[]>([]);
  const [categoriesLoaded, setCategoriesLoaded] = useState(false);
  const [offerings, setOfferings] = useState<{ id: string; title: string }[]>([]);
  const [viewPost, setViewPost] = useState<ExplorePost | null>(null);
  const exploreOverlayRestoreRef = useRef({
    createOpen: false,
    viewPost: null as ExplorePost | null,
  });
  const exploreOverlaySnapshotRef = useRef(exploreOverlayRestoreRef.current);
  exploreOverlaySnapshotRef.current = { createOpen, viewPost };
  useRestorableScreenOverlay(
    "explore-posts-overlay",
    createOpen || !!viewPost,
    () => {
      exploreOverlayRestoreRef.current = { ...exploreOverlaySnapshotRef.current };
      setCreateOpen(false);
      setViewPost(null);
    },
    () => {
      const snap = exploreOverlayRestoreRef.current;
      setCreateOpen(snap.createOpen);
      setViewPost(snap.viewPost);
    },
  );
  const [viewDetailMediaIndex, setViewDetailMediaIndex] = useState(0);
  const [editMode, setEditMode] = useState(false);
  const [editCaption, setEditCaption] = useState("");
  const [editSubmittingMode, setEditSubmittingMode] = useState<"publish" | "draft" | null>(null);
  const [editPrimaryCategorySlug, setEditPrimaryCategorySlug] = useState<string | null>(null);
  const [editTagInput, setEditTagInput] = useState("");
  const [editOfferingId, setEditOfferingId] = useState<string | null>(null);
  /** Existing media URLs (from API); user can remove before save */
  const [editRemoteUrls, setEditRemoteUrls] = useState<string[]>([]);
  const [editRemoteMeta, setEditRemoteMeta] = useState<Record<string, unknown>[]>([]);
  /** New library/camera picks — uploaded on save */
  const [editLocalAssets, setEditLocalAssets] = useState<PickedAsset[]>([]);
  const [editUploading, setEditUploading] = useState(false);
  const [maxVideoClipMs, setMaxVideoClipMs] = useState(60_000);
  const [uploadCaps, setUploadCaps] = useState<ExploreUploadCaps>({});
  const [videoUploadEnabled, setVideoUploadEnabled] = useState(true);
  const screenMountedRef = useRef(true);
  const uploadedByUriRef = useRef(new Map<string, UploadSlotResult>());
  const [extraPosts, setExtraPosts] = useState<ExplorePost[]>([]);
  const [loadingMorePosts, setLoadingMorePosts] = useState(false);
  const [reportTarget, setReportTarget] = useState<{
    type: ContentReportTargetType;
    id: string;
    title: string;
  } | null>(null);

  const { t } = useTranslation();
  const ep = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.explorePosts.${key}`, opts) as string,
    [t],
  );
  const soundPickerLabels = useMemo<ExploreSoundPickerLabels>(
    () => ({
      addMusic: ep("addMusic"),
      originalAudio: ep("originalAudio"),
      viewerHint: ep("soundViewerHint"),
      soundsEmpty: ep("soundsEmpty"),
      sectionPlatform: ep("soundsSectionPlatform"),
      sectionYours: ep("soundsSectionYours"),
      previewPlay: ep("soundPreviewPlay"),
      previewStop: ep("soundPreviewStop"),
    }),
    [ep],
  );
  const { user } = useAuth();
  const { confirmBlockUser, isBlocked } = useUserBlocks();

  const { data, loading, error, refresh, mutate, silentRefresh } = useApi<MinePostsResponse>(
    "/api/explore/posts/mine?limit=100&offset=0",
  );
  const { data: permissionData } = useApi<ProviderPermissionsResponse>("/api/provider/permissions");
  const { settings: safetySettings } = useSafetySettings();
  const ugcCreate = useSocialCapability("ugc_create");
  const commentCapability = useSocialCapability("comment");
  const hideSocialFeed = Boolean(safetySettings.hide_social_feed);
  const canCreateByStaffPermission = permissionData?.permissions?.create_explore_posts === true;
  const canCreateExplorePosts = canCreateByStaffPermission && ugcCreate.allowed;
  const canComment = commentCapability.allowed;
  const openControlsLabel = t("customer.safety.socialRestricted.openControls");
  const safetyControlsPath = "/(app)/(tabs)/more/settings/content-and-safety-controls" as const;

  const alertSafetyControls = useCallback(
    (body: string) => {
      alertAfterSheetsHidden(t("customer.accountSettings.contentSafetyTitle"), body, [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: openControlsLabel,
          onPress: () => router.push(safetyControlsPath as never),
        },
      ]);
    },
    [openControlsLabel, router, t],
  );

  const blockExploreUgcAction = useCallback(
    (permissionDeniedMessage: string): boolean => {
      if (!ugcCreate.allowed) {
        alertSafetyControls(t("customer.explorePost.safetyInteractionsOff"));
        return true;
      }
      if (!canCreateByStaffPermission) {
        alertAfterSheetsHidden(ep("permissionTitle"), permissionDeniedMessage);
        return true;
      }
      return false;
    },
    [alertSafetyControls, canCreateByStaffPermission, ep, t, ugcCreate.allowed],
  );
  const { execute: deletePost } = useApiMutation("delete");
  const { execute: createPost, loading: creating } = useApiMutation<ExplorePost>("post");
  const { execute: updatePost, loading: updating } = useApiMutation<ExplorePost>("patch");

  const commentsPath = viewPost ? `/api/explore/posts/${viewPost.id}/comments` : "";
  const { data: commentsResp, loading: commentsLoading, refresh: refreshComments } = useApi<{
    data: ExploreComment[];
  }>(commentsPath, { enabled: !!viewPost && !editMode });
  const { execute: postComment, loading: postingComment } = useApiMutation<ExploreComment>("post");

  const [commentBody, setCommentBody] = useState("");

  const openContentReport = useCallback(
    (type: ContentReportTargetType, id: string, title: string) => {
      setReportTarget({ type, id, title });
    },
    [],
  );

  const showPostSafetyMenu = useCallback(() => {
    if (!viewPost) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    alertAfterSheetsHidden(
      t("customer.explorePost.moreOptions", { defaultValue: "Post options" }),
      undefined,
      [
        {
          text: t("customer.contentReport.reportPost"),
          style: "destructive",
          onPress: () =>
            openContentReport("explore_post", viewPost.id, t("customer.contentReport.reportPost")),
        },
        { text: t("common.cancel"), style: "cancel" },
      ],
    );
  }, [openContentReport, t, viewPost]);

  useEffect(() => {
    setViewDetailMediaIndex(0);
  }, [viewPost?.id]);

  const showCommentSafetyMenu = useCallback(
    (comment: ExploreComment) => {
      const authorId = comment.author?.id ?? comment.user_id;
      const authorName = comment.author?.full_name;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const actions: Array<{ text: string; onPress?: () => void; style?: "cancel" | "destructive" }> = [
        {
          text: t("customer.contentReport.reportComment", { defaultValue: "Report comment" }),
          style: "destructive",
          onPress: () =>
            openContentReport(
              "explore_comment",
              comment.id,
              t("customer.contentReport.reportComment", { defaultValue: "Report comment" }),
            ),
        },
      ];
      if (authorId && authorId !== user?.id && !isBlocked(authorId)) {
        actions.push({
          text: t("customer.blockUser.confirmAction"),
          style: "destructive",
          onPress: () =>
            confirmBlockUser({
              userId: authorId,
              displayName: authorName ?? undefined,
              onBlocked: () => refreshComments(),
            }),
        });
      }
      actions.push({ text: t("common.cancel"), style: "cancel" });
      alertAfterSheetsHidden(authorName ?? t("customer.blockUser.defaultName"), undefined, actions);
    },
    [confirmBlockUser, isBlocked, openContentReport, refreshComments, t, user?.id],
  );

  const firstPagePosts = useMemo(() => {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.posts)) return data.posts;
    if (Array.isArray(data?.data)) return data.data;
    return [];
  }, [data]);
  const posts = useMemo(() => [...firstPagePosts, ...extraPosts], [firstPagePosts, extraPosts]);

  const analyticsTotals = useMemo(() => {
    let views = 0;
    let likes = 0;
    for (const p of posts) {
      views += typeof p.view_count === "number" ? p.view_count : 0;
      likes += typeof p.like_count === "number" ? p.like_count : 0;
    }
    return { views, likes };
  }, [posts]);

  const canLoadMorePosts =
    !Array.isArray(data) &&
    (typeof data?.total === "number"
      ? posts.length < data.total
      : Boolean(data?.pagination?.has_more));
  const comments: ExploreComment[] = commentsResp?.data ?? [];

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      setExtraPosts([]);
      await refresh();
    } finally {
      setRefreshing(false);
    }
  }, [refresh]);

  const loadMorePosts = useCallback(async () => {
    if (loadingMorePosts || !canLoadMorePosts) return;
    setLoadingMorePosts(true);
    try {
      const res = await api.get<MinePostsResponse>(`/api/explore/posts/mine?limit=100&offset=${posts.length}`);
      if (res.error) {
        alertAfterSheetsHidden(ep("loadMoreFailedTitle"), res.error.message ?? ep("tryAgain"));
        return;
      }
      const body = res.data;
      const next = Array.isArray(body) ? body : Array.isArray(body?.posts) ? body.posts : Array.isArray(body?.data) ? body.data : [];
      setExtraPosts((current) => [...current, ...next]);
    } finally {
      setLoadingMorePosts(false);
    }
  }, [canLoadMorePosts, ep, loadingMorePosts, posts.length]);

  useEffect(() => {
    api.get<GlobalCategory[] | { data: GlobalCategory[] }>("/api/public/categories/global").then((res) => {
      const body = res.data;
      const list = Array.isArray(body)
        ? body
        : body && typeof body === "object" && "data" in body && Array.isArray((body as { data: GlobalCategory[] }).data)
          ? (body as { data: GlobalCategory[] }).data
          : [];
      setCategories(list);
    }).catch(() => {}).finally(() => setCategoriesLoaded(true));
  }, []);

  useEffect(() => {
    api
      .get<{ id: string; title?: string }[] | { data: { id: string; title?: string }[] }>("/api/provider/services")
      .then((res) => {
        const body = res.data;
        const raw = Array.isArray(body)
          ? body
          : body && typeof body === "object" && "data" in body && Array.isArray((body as { data: { id: string; title?: string }[] }).data)
            ? (body as { data: { id: string; title?: string }[] }).data
            : [];
        setOfferings(
          raw.map((o) => ({
            id: o.id,
            title: typeof o.title === "string" && o.title.trim() ? o.title.trim() : ep("serviceFallback"),
          })),
        );
      })
      .catch(() => setOfferings([]));
  }, [ep]);

  useEffect(() => {
    if (params.create === "1" && canCreateExplorePosts) {
      // Pre-seed from the "post your work" completion flow (booking detail → this deep link).
      if (params.caption) setCaption(String(params.caption));
      if (params.offeringId) setOfferingId(String(params.offeringId));
      if (params.bookingId) setPreseedBookingId(String(params.bookingId));
      if (params.addToGallery != null) setAlsoAddToGallery(params.addToGallery === "1" || params.addToGallery === "true");
      setCreateOpen(true);
    }
  }, [params.create, params.caption, params.offeringId, params.bookingId, params.addToGallery, canCreateExplorePosts]);

  const diversityTip = useMemo(() => {
    if (posts.length < 3 || categories.length < 2) return null;
    const bySlug: Record<string, number> = {};
    for (const p of posts) {
      const slug = p.primary_category_id
        ? (categories.find((c) => c.id === p.primary_category_id)?.slug ?? "_none")
        : "_none";
      bySlug[slug] = (bySlug[slug] ?? 0) + 1;
    }
    const entries = Object.entries(bySlug).filter(([k]) => k !== "_none").sort((a, b) => b[1] - a[1]);
    if (entries.length === 0) return null;
    const [topSlug, topCount] = entries[0];
    if (topCount < posts.length * 0.5) return null;
    const topName = categories.find((c) => c.slug === topSlug)?.name ?? topSlug;
    const other = categories.find((c) => c.slug !== topSlug);
    if (!other) return null;
    return ep("diversityTip", { topName, otherName: other.name });
  }, [ep, posts, categories]);

  useEffect(() => {
    if (!editMode || !viewPost) return;
    setEditSlideOverlays(overlaysFromPostMeta(viewPost.media_meta as unknown[] | undefined));
    setEditOverlayDraft("");
    setEditOverlaySlideIndex(0);
    setEditOverlayActiveLayerIndex(-1);
  }, [editMode, viewPost?.id, viewPost?.media_meta]);

  useEffect(() => {
    setOverlayActiveLayerIndex(-1);
    setOverlayDraft("");
  }, [overlaySlideIndex]);

  useEffect(() => {
    setEditOverlayActiveLayerIndex(-1);
    setEditOverlayDraft("");
  }, [editOverlaySlideIndex]);

  const openView = useCallback((post: ExplorePost) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setViewPost(post);
    setEditMode(false);
    setEditCaption(post.caption ?? "");
    const cat = post.primary_category_id
      ? categories.find((c) => c.id === post.primary_category_id)
      : null;
    setEditPrimaryCategorySlug(cat?.slug ?? null);
    setEditTagInput(
      Array.isArray(post.tags) && post.tags.length ? post.tags.join(", ") : "",
    );
    setEditOfferingId(post.offering_id ?? null);
    setEditRemoteUrls([...(post.media_urls ?? [])]);
    setEditLocalAssets([]);
    setEditSoundId((post as ExplorePost & { sound_id?: string | null }).sound_id ?? null);
  }, [categories]);

  const enterEditMode = useCallback(
    (post: ExplorePost) => {
      setEditCaption(post.caption ?? "");
      const cat = post.primary_category_id
        ? categories.find((c) => c.id === post.primary_category_id)
        : null;
      setEditPrimaryCategorySlug(cat?.slug ?? null);
      setEditTagInput(Array.isArray(post.tags) && post.tags.length ? post.tags.join(", ") : "");
      setEditOfferingId(post.offering_id ?? null);
      setEditRemoteUrls([...(post.media_urls ?? [])]);
      setEditRemoteMeta(
        Array.isArray(post.media_meta)
          ? (post.media_meta as Record<string, unknown>[]).map((row) => ({ ...row }))
          : [],
      );
      setEditLocalAssets([]);
      setEditMode(true);
    },
    [categories],
  );

  const handledOpenPostIdRef = useRef<string | null>(null);
  useEffect(() => {
    const postId = params.openPostId?.trim();
    if (!postId || !canCreateExplorePosts || !categoriesLoaded) return;
    if (handledOpenPostIdRef.current === postId) return;
    handledOpenPostIdRef.current = postId;
    const viewOnly = params.openPostMode === "view";
    router.setParams({ openPostId: undefined, openPostMode: undefined } as never);
    void api
      .get<ExplorePost>(`/api/explore/posts/mine?id=${encodeURIComponent(postId)}`)
      .then((res) => {
        if (!screenMountedRef.current || res.error || !res.data) return;
        openView(res.data);
        if (!viewOnly) enterEditMode(res.data);
      });
  }, [params.openPostId, params.openPostMode, canCreateExplorePosts, categoriesLoaded, openView, enterEditMode, router]);

  const handleDelete = useCallback(
    (post: ExplorePost) => {
      if (blockExploreUgcAction(ep("noPermissionManage"))) return;
      alertAfterSheetsHidden(
        ep("deletePostTitle"),
        ep("deletePostConfirm"),
        [
          { text: ep("cancel"), style: "cancel" },
          {
            text: ep("delete"),
            style: "destructive",
            onPress: async () => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              const { error: err } = await deletePost(`/api/explore/posts/${post.id}`, {});
              if (err) {
                alertAfterSheetsHidden(ep("errorTitle"), err);
              } else {
                setViewPost(null);
                refresh();
              }
            },
          },
        ]
      );
    },
    [blockExploreUgcAction, deletePost, ep, refresh]
  );

  const editMediaSlotsLeft = 5 - editRemoteUrls.length - editLocalAssets.length;
  const createMediaSlotsLeft = 5 - selectedAssets.length;

  const handleMediaFlowCommit = useCallback((commit: MediaFlowCommit) => {
    if (commit.type === "append") {
      if (commit.target === "create") {
        setSelectedAssets((prev) => [...prev, ...commit.assets].slice(0, 5));
      } else {
        setEditLocalAssets((prev) => [...prev, ...commit.assets]);
      }
    } else if (commit.type === "appendOne") {
      if (commit.target === "create") {
        setSelectedAssets((prev) => [...prev, commit.asset].slice(0, 5));
      } else {
        setEditLocalAssets((prev) => [...prev, commit.asset]);
      }
    } else if (commit.type === "replace") {
      if (commit.target === "create") {
        setSelectedAssets((prev) => prev.map((a, i) => (i === commit.index ? commit.asset : a)));
      } else {
        setEditLocalAssets((prev) => prev.map((a, i) => (i === commit.index ? commit.asset : a)));
      }
    }
  }, []);

  const mediaFlow = useExploreMediaFlow({
    caps: { ...uploadCaps, max_duration_ms: maxVideoClipMs },
    videoUploadEnabled,
    ep,
    slotsLeft: (target) => (target === "create" ? createMediaSlotsLeft : editMediaSlotsLeft),
    onCommit: handleMediaFlowCommit,
  });

  useEffect(() => {
    screenMountedRef.current = true;
    return () => {
      screenMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (mediaFlow.state.step === "picking") {
      void mediaFlow.runLibraryPick();
    }
  }, [mediaFlow.state.step, mediaFlow.runLibraryPick]);
  const hasVideoInEdit = useMemo(
    () => editRemoteUrls.some((url) => isVideoUrl(url)) || editLocalAssets.some((a) => isVideoAsset(a)),
    [editRemoteUrls, editLocalAssets],
  );
  const hasVideoFirstInEditForSound = useMemo(() => {
    if (editRemoteUrls.length > 0) return isVideoUrl(editRemoteUrls[0]);
    if (editLocalAssets.length > 0) return isVideoAsset(editLocalAssets[0]);
    return false;
  }, [editRemoteUrls, editLocalAssets]);

  const resolveExploreUpload = useCallback(async (asset: PickedAsset, index: number) => {
    const cached = uploadedByUriRef.current.get(asset.uri);
    if (cached?.path && !cached.error) return withAssetTrim(asset, cached);
    const res = await uploadExploreMediaAsset(asset, index);
    if (res.path && !res.error) uploadedByUriRef.current.set(asset.uri, res);
    return res;
  }, []);

  const handleSaveEdit = useCallback(async (publish: boolean) => {
    if (!viewPost) return;
    if (blockExploreUgcAction(ep("noPermissionManage"))) return;
    if (mediaFlow.isBusy) {
      alertAfterSheetsHidden(ep("trimVideoTitle"), ep("trimVideoFinishFirst"));
      return;
    }
    const totalMedia = editRemoteUrls.length + editLocalAssets.length;
    if (totalMedia === 0) {
      alertAfterSheetsHidden(ep("addMediaTitle"), ep("addMediaBody"));
      return;
    }
    if (totalMedia > 5) {
      alertAfterSheetsHidden(ep("tooManyMediaTitle"), ep("tooManyMediaBody"));
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setEditSubmittingMode(publish ? "publish" : "draft");
    setEditUploading(true);
    try {
      const uploadSlots: UploadSlotResult[] = [];
      for (let i = 0; i < editLocalAssets.length; i++) {
        const asset = editLocalAssets[i];
        const res = await resolveExploreUpload(asset, i);
        if (res.error || !res.path) {
          alertAfterSheetsHidden(ep("uploadFailedTitle"), res.error ?? ep("uploadFailedBody"));
          return;
        }
        uploadSlots.push(res);
      }
      const media_urls = [...editRemoteUrls, ...uploadSlots.map((s) => s.path!)];
      const media_meta = applySlideOverlaysToMediaMeta(
        [
          ...editRemoteUrls.map((url, i) => {
            const prev = editRemoteMeta[i];
            return (prev ?? { kind: isVideoUrl(url) ? "video" : "image" }) as Record<string, unknown>;
          }),
          ...mediaMetaFromUploads(uploadSlots),
        ],
        editSlideOverlays,
      );
      const tags = [
        ...new Set(
          editTagInput
            .split(/[,]+/)
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean),
        ),
      ].slice(0, 20);

      const originalUrls = viewPost.media_urls ?? [];
      const mediaUrlsUnchanged =
        editLocalAssets.length === 0 &&
        editRemoteUrls.length === originalUrls.length &&
        editRemoteUrls.every((u, i) => u === originalUrls[i]);

      const payload: Record<string, unknown> = {
        caption: editCaption.trim() || null,
        status: publish ? "published" : "draft",
        primary_category_slug: editPrimaryCategorySlug ?? null,
        tags,
        offering_id: editOfferingId,
        ...(publish && alsoAddToGallery ? { also_add_to_gallery: true } : {}),
        ...(hasVideoFirstInEditForSound ? { sound_id: editSoundId } : { sound_id: null }),
      };
      if (mediaUrlsUnchanged) {
        payload.media_meta = media_meta;
      } else {
        payload.media_urls = media_urls;
        payload.media_meta = media_meta;
      }

      const { data: updated, error: err } = await updatePost(
        `/api/explore/posts/${viewPost.id}`,
        payload,
      );
      if (err) {
        alertAfterSheetsHidden(publish ? ep("couldntPublish") : ep("couldntSaveDraft"), err);
        return;
      }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (updated) setViewPost(updated);
      setEditMode(false);
      setEditLocalAssets([]);
      for (const asset of editLocalAssets) uploadedByUriRef.current.delete(asset.uri);
      silentRefresh();
    } finally {
      setEditUploading(false);
      setEditSubmittingMode(null);
    }
  }, [
    viewPost,
    editCaption,
    editPrimaryCategorySlug,
    editTagInput,
    editOfferingId,
    editRemoteUrls,
    editRemoteMeta,
    editLocalAssets,
    editSlideOverlays,
    hasVideoInEdit,
    editSoundId,
    mediaFlow.isBusy,
    updatePost,
    silentRefresh,
    resolveExploreUpload,
    blockExploreUgcAction,
    alsoAddToGallery,
    ep,
  ]);

  useEffect(() => {
    if (!createOpen && !editMode && !mediaFlow.isBusy) return;
    void api
      .fetch<{
        max_duration_ms?: number;
        max_video_bytes?: number;
        max_image_bytes?: number;
        sound_catalog_enabled?: boolean;
        video_upload_enabled?: boolean;
      }>("/api/explore/upload", {
        method: "GET",
      })
      .then((res) => {
        if (res.data?.max_duration_ms) setMaxVideoClipMs(res.data.max_duration_ms);
        setUploadCaps({
          max_duration_ms: res.data?.max_duration_ms,
          max_video_bytes: res.data?.max_video_bytes,
          max_image_bytes: res.data?.max_image_bytes,
        });
        setSoundCatalogEnabled(res.data?.sound_catalog_enabled === true);
        setVideoUploadEnabled(res.data?.video_upload_enabled !== false);
      });
  }, [createOpen, editMode, mediaFlow.isBusy]);

  const onPostDraftSheetHidden = useCallback(() => {
    if (!screenMountedRef.current) return;
    mediaFlow.onDraftHidden();
  }, [mediaFlow]);

  const pickMediaForEdit = useCallback(() => {
    mediaFlow.openLibrary("edit");
  }, [mediaFlow]);

  const pickFromCameraForEdit = useCallback(() => {
    mediaFlow.openCamera("edit");
  }, [mediaFlow]);

  const removeEditRemote = useCallback((index: number) => {
    setEditRemoteUrls((prev) => prev.filter((_, i) => i !== index));
    setEditRemoteMeta((prev) => prev.filter((_, i) => i !== index));
    setEditSlideOverlays((prev) => reindexSlideOverlaysAfterRemove(prev, index));
    setEditOverlaySlideIndex((prev) => (prev > index ? prev - 1 : prev === index ? Math.max(0, prev - 1) : prev));
  }, []);

  const removeEditLocal = useCallback(
    (index: number) => {
      const removedSlideIndex = editRemoteUrls.length + index;
      setEditLocalAssets((prev) => {
        const removed = prev[index];
        if (removed) uploadedByUriRef.current.delete(removed.uri);
        return prev.filter((_, i) => i !== index);
      });
      setEditSlideOverlays((prev) => reindexSlideOverlaysAfterRemove(prev, removedSlideIndex));
      setEditOverlaySlideIndex((prev) =>
        prev > removedSlideIndex ? prev - 1 : prev === removedSlideIndex ? Math.max(0, prev - 1) : prev,
      );
    },
    [editRemoteUrls.length],
  );

  const resetCreateForm = useCallback(() => {
    setSelectedAssets([]);
    setCaption("");
    setSubmittingMode(null);
    setPrimaryCategorySlug(null);
    setOfferingId(null);
    setAlsoAddToGallery(true);
    setPreseedBookingId(null);
    setTagInput("");
    setSoundId(null);
    setOverlayDraft("");
    setSlideOverlays({});
    setOverlaySlideIndex(0);
    setOverlayActiveLayerIndex(-1);
    setOverlayCaptionScrollLock(false);
    uploadedByUriRef.current.clear();
    mediaFlow.resetFlow();
  }, [mediaFlow]);

  useEffect(() => {
    const needsSounds =
      soundCatalogEnabled &&
      ((createOpen && hasVideoFirstForSound) || (editMode && hasVideoFirstInEditForSound));
    if (!needsSounds) {
      if (!hasVideoFirstForSound) setSoundId(null);
      return;
    }
    void api.get<{ data: ExploreSoundPickerItem[] }>("/api/explore/sounds/mine").then((res) => {
      const raw = (res.data as { data?: unknown })?.data ?? res.data;
      const list = Array.isArray(raw) ? raw : Array.isArray((raw as { data?: unknown })?.data) ? (raw as { data: ExploreSoundPickerItem[] }).data : [];
      setProviderSounds(list as ExploreSoundPickerItem[]);
    }).catch(() => setProviderSounds([]));
  }, [hasVideoFirstForSound, hasVideoFirstInEditForSound, createOpen, editMode, soundCatalogEnabled]);

  const openCreate = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    resetCreateForm();
    setCreateOpen(true);
  }, [resetCreateForm]);

  const closeCreate = useCallback(() => {
    if (uploading || creating || mediaFlow.isBusy) return;
    resetCreateForm();
    setCreateOpen(false);
  }, [uploading, creating, resetCreateForm, mediaFlow.isBusy]);

  const pickMedia = useCallback(() => {
    mediaFlow.openLibrary("create");
  }, [mediaFlow]);

  const pickFromCamera = useCallback(() => {
    mediaFlow.openCamera("create");
  }, [mediaFlow]);

  const removeAsset = useCallback((index: number) => {
    setSelectedAssets((prev) => {
      const removed = prev[index];
      if (removed) uploadedByUriRef.current.delete(removed.uri);
      return prev.filter((_, i) => i !== index);
    });
    setSlideOverlays((prev) => reindexSlideOverlaysAfterRemove(prev, index));
    setOverlaySlideIndex((prev) => (prev > index ? prev - 1 : prev === index ? Math.max(0, prev - 1) : prev));
  }, []);

  const submitPost = useCallback(async (publish: boolean) => {
    if (blockExploreUgcAction(ep("noPermissionCreate"))) return;
    if (mediaFlow.isBusy) {
      alertAfterSheetsHidden(ep("trimVideoTitle"), ep("trimVideoFinishFirst"));
      return;
    }
    if (selectedAssets.length === 0) {
      alertAfterSheetsHidden(ep("addMediaTitle"), ep("addMediaBody"));
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setSubmittingMode(publish ? "publish" : "draft");
    setUploading(true);
    const uploadSlots: UploadSlotResult[] = [];
    try {
      for (let i = 0; i < selectedAssets.length; i++) {
        const asset = selectedAssets[i];
        const res = await resolveExploreUpload(asset, i);
        if (res.error || !res.path) {
          alertAfterSheetsHidden(
            ep("uploadFailedTitle"),
            ep("uploadFailedItem", {
              message: res.error ?? ep("uploadFailedBody"),
              current: i + 1,
              total: selectedAssets.length,
            }),
          );
          setUploading(false);
          setSubmittingMode(null);
          return;
        }
        uploadSlots.push(res);
      }
      const paths = uploadSlots.map((s) => s.path!);
      const media_meta = applySlideOverlaysToMediaMeta(mediaMetaFromUploads(uploadSlots), slideOverlays);
      const tags = [...new Set(tagInput.split(/[,]+/).map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(
        0,
        20,
      );
      const { data: created, error: createErr } = await createPost("/api/explore/posts", {
        caption: caption.trim() || null,
        media_urls: paths,
        media_meta,
        status: publish ? "published" : "draft",
        ...(primaryCategorySlug ? { primary_category_slug: primaryCategorySlug } : {}),
        ...(tags.length ? { tags } : {}),
        ...(offeringId ? { offering_id: offeringId } : {}),
        ...(alsoAddToGallery ? { also_add_to_gallery: true } : {}),
        ...(hasVideoFirstForSound && soundId ? { sound_id: soundId } : {}),
        ...(preseedBookingId ? { booking_id: preseedBookingId } : {}),
      });
      setUploading(false);
      setSubmittingMode(null);
      if (createErr) {
        alertAfterSheetsHidden(
          publish ? ep("couldntPublish") : ep("couldntSaveDraft"),
          createErr,
        );
        return;
      }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (created) mutate(prependMinePost(data, created));
      resetCreateForm();
      setCreateOpen(false);
      const returnBookingId = params.bookingId || preseedBookingId;
      const leavingForBooking = Boolean(publish && params.returnTo === "booking" && returnBookingId);
      if (!leavingForBooking) silentRefresh();
      if (leavingForBooking && returnBookingId) {
        navigateAfterSheetHidden(() => {
          router.replace(
            `/(app)/(tabs)/more/bookings/${returnBookingId}?posted=1` as never,
          );
        });
        return;
      }
    } catch (e) {
      setUploading(false);
      setSubmittingMode(null);
      alertAfterSheetsHidden(
        publish ? ep("couldntPublish") : ep("couldntSaveDraft"),
        e instanceof Error ? e.message : ep("somethingWentWrong"),
      );
    }
  }, [blockExploreUgcAction, mediaFlow.isBusy, selectedAssets, caption, primaryCategorySlug, offeringId, alsoAddToGallery, hasVideoFirstForSound, soundId, preseedBookingId, params.bookingId, params.returnTo, tagInput, slideOverlays, createPost, data, mutate, silentRefresh, resolveExploreUpload, resetCreateForm, router, ep]);

  const openCreateIfAllowed = useCallback(() => {
    if (blockExploreUgcAction(ep("noPermissionCreate"))) return;
    openCreate();
  }, [blockExploreUgcAction, ep, openCreate]);

  const createHeaderAction = canCreateExplorePosts ? (
    <TouchableOpacity
      onPress={openCreateIfAllowed}
      style={twStyle("h-11 w-11 items-center justify-center rounded-full bg-[#ec4899] shadow-sm")}
      accessibilityLabel={ep("createPostA11y")}
      accessibilityRole="button"
      hitSlop={6}
    >
      <Ionicons name="add" size={26} color="#fff" />
    </TouchableOpacity>
  ) : undefined;

  const openExploreFeed = useCallback(() => {
    const url = `${explorePublicBase()}/explore`;
    pushInAppBrowser(router, url, ep("exploreBrowserTitle"));
  }, [ep, router]);

  const openPublicPost = useCallback(
    (postId: string) => {
      const url = `${explorePublicBase()}/explore/${postId}`;
      pushInAppBrowser(router, url, ep("publicPostBrowserTitle"));
    },
    [ep, router],
  );

  const renderExploreGridItem = useCallback(
    ({ item: post, index }: { item: ExplorePost; index: number }) => {
      const thumb = post.display_url ?? post.media_urls?.[0];
      const col = index % exploreGridColumns;
      return (
        <TouchableOpacity
          onPress={() => openView(post)}
          activeOpacity={0.85}
          style={{
            width: exploreGridCellSize,
            height: exploreGridCellSize,
            marginEnd: col === exploreGridColumns - 1 ? 0 : exploreGridGap,
            marginBottom: exploreGridGap,
            overflow: "hidden",
            backgroundColor: "#f3f4f6",
          }}
          accessibilityRole="button"
          accessibilityLabel={
            post.caption ? ep("gridPostA11y", { caption: post.caption.slice(0, 80) }) : ep("gridPostFallbackA11y")
          }
        >
          {thumb ? (
            <ExploreFeedMediaThumb uri={thumb} height={exploreGridCellSize} />
          ) : (
            <View style={twStyle("h-full w-full items-center justify-center")}>
              <Ionicons name="image-outline" size={28} color="#d1d5db" />
            </View>
          )}
          {post.status !== "published" ? (
            <View
              style={{
                position: "absolute",
                top: 6,
                left: 6,
                backgroundColor: "rgba(0,0,0,0.55)",
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 4,
              }}
              pointerEvents="none"
            >
              <Text style={{ fontSize: 10, fontWeight: "600", color: "#fff" }}>{ep("draftBadge")}</Text>
            </View>
          ) : null}
          {(post.media_urls?.length ?? 0) > 1 ? (
            <View style={{ position: "absolute", top: 6, right: 6 }} pointerEvents="none">
              <Ionicons name="layers-outline" size={18} color="rgba(255,255,255,0.95)" />
            </View>
          ) : null}
          <ExplorePostProviderStatusChip post={post} ep={ep} />
        </TouchableOpacity>
      );
    },
    [
      ep,
      exploreGridCellSize,
      exploreGridColumns,
      exploreGridGap,
      openView,
    ],
  );

  const exploreListHeader = useMemo(() => {
    if (posts.length === 0) return null;
    return (
      <>
        <View style={twStyle("mb-3 mt-1 flex-row flex-wrap items-center gap-2 rounded-xl bg-pink-50 p-3")}>
          <Ionicons name="gift-outline" size={20} color="#be185d" />
          <Text style={twStyle("min-w-[48%] flex-1 text-sm text-pink-900")}>
            {ep("rewardsBanner")}
          </Text>
          <TouchableOpacity
            onPress={openCreateIfAllowed}
            style={twStyle("rounded-lg bg-pink-600 px-3 py-2")}
            accessibilityLabel={ep("createNewPostA11y")}
            accessibilityRole="button"
          >
            <Text style={twStyle("text-xs font-semibold text-white")}>{ep("postNow")}</Text>
          </TouchableOpacity>
        </View>
        <View
          style={twStyle("mb-4 flex-row flex-wrap items-center gap-y-2 rounded-xl border border-gray-100 bg-gray-50 p-4")}
        >
          <View style={twStyle("me-6 flex-row items-center gap-2")}>
            <Ionicons name="eye-outline" size={20} color="#6b7280" />
            <Text style={twStyle("text-sm text-gray-600")}>{ep("totalViews")}</Text>
            <Text style={twStyle("text-base font-semibold text-gray-900")}>{analyticsTotals.views}</Text>
          </View>
          <View style={twStyle("me-6 flex-row items-center gap-2")}>
            <Ionicons name="heart-outline" size={20} color="#6b7280" />
            <Text style={twStyle("text-sm text-gray-600")}>{ep("totalLikes")}</Text>
            <Text style={twStyle("text-base font-semibold text-gray-900")}>{analyticsTotals.likes}</Text>
          </View>
          <TouchableOpacity
            onPress={openExploreFeed}
            style={twStyle("ms-auto flex-row items-center gap-1")}
            accessibilityRole="button"
            accessibilityLabel={ep("openExploreFeedA11y")}
          >
            <Ionicons name="open-outline" size={18} color="#db2777" />
            <Text style={twStyle("text-sm font-semibold text-[#db2777]")}>{ep("viewExplore")}</Text>
          </TouchableOpacity>
        </View>
        <Text style={twStyle("mb-2 px-1 text-xs font-medium uppercase tracking-wide text-gray-500")}>
          {ep("yourPosts")}
        </Text>
      </>
    );
  }, [
    posts.length,
    analyticsTotals.views,
    analyticsTotals.likes,
    openCreateIfAllowed,
    openExploreFeed,
    ep,
  ]);

  const exploreListFooter = useMemo(() => {
    if (!canLoadMorePosts) return null;
    return (
      <TouchableOpacity
        onPress={() => void loadMorePosts()}
        disabled={loadingMorePosts}
        style={twStyle("mt-2 items-center rounded-xl border border-gray-200 bg-white px-4 py-3")}
        accessibilityRole="button"
        accessibilityLabel={ep("loadMoreA11y")}
      >
        {loadingMorePosts ? (
          <ActivityIndicator color="#ec4899" />
        ) : (
          <Text style={twStyle("text-sm font-semibold text-[#ec4899]")}>{ep("loadMore")}</Text>
        )}
      </TouchableOpacity>
    );
  }, [canLoadMorePosts, ep, loadMorePosts, loadingMorePosts]);

  const handleEndReachedExplore = useCallback(() => {
    if (!canLoadMorePosts || loadingMorePosts) return;
    void loadMorePosts();
  }, [canLoadMorePosts, loadingMorePosts, loadMorePosts]);

  if (loading && !data) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader
          title={ep("title")}
          showBack
          subtitle={ep("subtitle")}
          rightAction={createHeaderAction}
        />
        <View style={twStyle("flex-1 items-center justify-center py-12")}>
          <LoadingState />
        </View>
      </ScreenContainer>
    );
  }

  if (error && !data) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader
          title={ep("title")}
          showBack
          subtitle={ep("subtitle")}
          rightAction={createHeaderAction}
        />
        <View style={twStyle("flex-1 justify-center px-4")}>
          <ErrorState message={error} onRetry={refresh} />
        </View>
      </ScreenContainer>
    );
  }

  const scrollBottomPad = tabScreenScrollBottomPadding(insets.bottom, 24) + 64;

  if (hideSocialFeed) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={ep("title")} showBack subtitle={ep("subtitle")} />
        <View style={twStyle("flex-1 justify-center px-6")}>
          <EmptyState
            icon="eye-off-outline"
            title={ep("socialHiddenTitle")}
            description={ep("socialHiddenBody")}
          />
          <TouchableOpacity
            onPress={() => router.push("/(app)/(tabs)/more/settings/content-and-safety-controls" as never)}
            style={twStyle("mt-4 self-center")}
            accessibilityRole="button"
          >
            <Text style={twStyle("text-sm font-semibold text-primary")}>
              {t("customer.safety.socialRestricted.openControls")}
            </Text>
          </TouchableOpacity>
        </View>
      </ScreenContainer>
    );
  }

  const trimEditor = resolveTrimEditorStep(mediaFlow.state);

  return (
    <ScreenContainer scrollable={false}>
      <View style={{ flex: 1, minHeight: 0 }}>
        <ScreenHeader title={ep("title")} showBack subtitle={ep("subtitle")} rightAction={createHeaderAction} />

        <FlatList
          key={`explore-grid-${exploreGridColumns}`}
          style={twStyle("flex-1")}
          data={posts}
          numColumns={exploreGridColumns}
          keyExtractor={(item: ExplorePost) => item.id}
          renderItem={renderExploreGridItem}
          ListHeaderComponent={exploreListHeader ?? undefined}
          ListFooterComponent={exploreListFooter ?? undefined}
          ListEmptyComponent={
            <EmptyState
              icon="camera-outline"
              title={ep("emptyTitle")}
              description={ep("emptyBody")}
              actionLabel={ep("emptyAction")}
              onAction={openCreate}
            />
          }
          contentContainerStyle={{
            paddingBottom: scrollBottomPad,
            flexGrow: 1,
          }}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
          }
          showsVerticalScrollIndicator={false}
          onEndReached={handleEndReachedExplore}
          onEndReachedThreshold={0.35}
          initialNumToRender={18}
          windowSize={7}
        />

        <TouchableOpacity
          onPress={openCreateIfAllowed}
          style={{
            position: "absolute",
            right: 12,
            bottom: tabScreenScrollBottomPadding(insets.bottom, 8),
            width: 56,
            height: 56,
            borderRadius: 28,
            backgroundColor: "#ec4899",
            alignItems: "center",
            justifyContent: "center",
            elevation: 6,
            shadowColor: "#000",
            shadowOffset: { width: 0, height: 3 },
            shadowOpacity: 0.22,
            shadowRadius: 5,
          }}
          accessibilityLabel={ep("createPostA11y")}
          accessibilityRole="button"
          activeOpacity={0.9}
        >
          <Ionicons name="add" size={30} color="#fff" />
        </TouchableOpacity>
      </View>

      <BottomSheet
        visible={createOpen && mediaFlow.state.step === "idle"}
        onClose={closeCreate}
        onModalHide={onPostDraftSheetHidden}
        title={ep("newPostTitle")}
        subtitle={ep("newPostSubtitle")}
        scrollEnabled={!overlayCaptionScrollLock}
      >
        <View style={twStyle("mb-4 flex-row gap-2")}>
          <TouchableOpacity
            onPress={pickMedia}
            disabled={!!mediaFlow.isBusy || createMediaSlotsLeft <= 0}
            style={twStyle(
              `flex-1 flex-row items-center justify-center rounded-xl border-2 border-dashed border-gray-300 bg-gray-50 py-5 px-2 ${mediaFlow.isBusy || createMediaSlotsLeft <= 0 ? "opacity-50" : ""}`,
            )}
          >
            <Ionicons name="images-outline" size={24} color="#9ca3af" />
            <Text style={twStyle("ms-2 text-center text-xs font-medium text-gray-600")}>
              {selectedAssets.length > 0 ? ep("libraryCount", { count: selectedAssets.length }) : ep("library")}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={pickFromCamera}
            disabled={!!mediaFlow.isBusy || createMediaSlotsLeft <= 0}
            style={twStyle(
              `flex-1 flex-row items-center justify-center rounded-xl border-2 border-dashed border-gray-300 bg-gray-50 py-5 px-2 ${mediaFlow.isBusy || createMediaSlotsLeft <= 0 ? "opacity-50" : ""}`,
            )}
          >
            <Ionicons name="camera-outline" size={24} color="#9ca3af" />
            <Text style={twStyle("ms-2 text-center text-xs font-medium text-gray-600")}>{ep("camera")}</Text>
          </TouchableOpacity>
        </View>
        {selectedAssets.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={twStyle("-mx-1 mb-4")}
          >
            {selectedAssets.map((asset, i) => (
              <TouchableOpacity
                key={`${asset.uri}-${i}`}
                activeOpacity={0.85}
                onPress={() => setOverlaySlideIndex(i)}
                style={twStyle(
                  `me-2 h-20 w-20 overflow-hidden rounded-lg bg-gray-100 ${overlaySlideIndex === i ? "border-2 border-violet-600" : ""}`,
                )}
              >
                <LocalMediaPreview asset={asset} size={80} />
                {visibleOverlayCount(slideOverlays[i]) > 0 ? (
                  <View style={twStyle("absolute bottom-1 left-1 rounded bg-violet-600 px-1")}>
                    <Text style={twStyle("text-[10px] font-medium text-white")}>Aa</Text>
                  </View>
                ) : null}
                {isVideoAsset(asset) ? (
                  <TouchableOpacity
                    onPress={() => mediaFlow.retrim("create", i, asset)}
                    style={twStyle("absolute left-1 top-1 h-6 w-6 items-center justify-center rounded-full bg-black/60")}
                    accessibilityLabel={ep("trimVideoTitle")}
                  >
                    <Ionicons name="cut-outline" size={13} color="#fff" />
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity
                  onPress={() => removeAsset(i)}
                  style={twStyle("absolute right-1 top-1 h-6 w-6 items-center justify-center rounded-full bg-black/60")}
                  accessibilityLabel={ep("removeMediaA11y")}
                >
                  <Ionicons name="close" size={14} color="#fff" />
                </TouchableOpacity>
              </TouchableOpacity>
            ))}
          </ScrollView>
        ) : null}
        {selectedAssets.length > 0 ? (
          <View style={twStyle("mb-4 rounded-xl border border-gray-200 bg-gray-50 p-3")}>
            <Text style={twStyle("mb-1 text-sm font-medium text-gray-800")}>{ep("onMediaText")}</Text>
            <Text style={twStyle("mb-2 text-xs text-gray-500")}>{ep("onMediaTextHint")}</Text>
            <View style={twStyle("flex-row items-end gap-2")}>
              <TextInput
                style={twStyle("min-h-[44px] flex-1 rounded-lg border border-gray-200 bg-white px-3 py-2 text-base text-gray-900")}
                placeholder={ep("onMediaTextPlaceholder")}
                placeholderTextColor="#9ca3af"
                value={overlayDraft}
                onChangeText={(text) => {
                  setOverlayDraft(text);
                  const idx = Math.min(overlaySlideIndex, selectedAssets.length - 1);
                  if (idx < 0) return;
                  const res = applyOverlayDraftText(slideOverlays, idx, overlayActiveLayerIndex, text);
                  setSlideOverlays(res.next);
                  setOverlayActiveLayerIndex(res.activeLayerIndex);
                }}
              />
              <TouchableOpacity
                onPress={() => {
                  setOverlayActiveLayerIndex(-1);
                  setOverlayDraft("");
                }}
                disabled={overlayActiveLayerIndex < 0}
                style={twStyle(`rounded-lg bg-violet-600 px-4 py-3 ${overlayActiveLayerIndex < 0 ? "opacity-50" : ""}`)}
              >
                <Text style={twStyle("text-sm font-medium text-white")}>{ep("addTextLayer")}</Text>
              </TouchableOpacity>
            </View>
            {visibleOverlayCount(slideOverlays[overlaySlideIndex]) > 0 && selectedAssets[overlaySlideIndex]
              ? (() => {
                  const asset = selectedAssets[overlaySlideIndex]!;
                  const decoded = photoDecodedByUri[asset.uri];
                  const frame = exploreFrameForAsset(asset, decoded);
                  const stage = computeExploreOverlayStageSize(
                    frame.frameWidth,
                    frame.frameHeight,
                    overlayStageMaxWidth,
                    overlayStageMaxHeight,
                  );
                  return (
                    <ExploreSlideOverlayComposer
                      key={`${overlaySlideIndex}-${asset.uri}`}
                      dragHint={ep("onMediaTextDragHint")}
                      frameWidth={frame.frameWidth}
                      frameHeight={frame.frameHeight}
                      frameReady={frame.known}
                      mediaKind={frame.mediaKind}
                      stageMaxWidth={overlayStageMaxWidth}
                      stageMaxHeight={overlayStageMaxHeight}
                      onGestureActive={setOverlayCaptionScrollLock}
                      activeLayerIndex={overlayActiveLayerIndex}
                      onSelectLayer={(layerIndex) => {
                        setOverlayActiveLayerIndex(layerIndex);
                        setOverlayDraft(slideOverlays[overlaySlideIndex]?.[layerIndex]?.text ?? "");
                      }}
                      preview={
                        <LocalMediaPreview
                          asset={asset}
                          width={stage.width}
                          height={stage.height}
                          composerStage
                          onDecodedPhotoSize={(size) =>
                            setPhotoDecodedByUri((prev) => ({ ...prev, [asset.uri]: size }))
                          }
                        />
                      }
                      overlays={slideOverlays[overlaySlideIndex] ?? []}
                      onChangeOverlays={(layers) =>
                        setSlideOverlays((prev) => ({ ...prev, [overlaySlideIndex]: layers }))
                      }
                    />
                  );
                })()
              : null}
          </View>
        ) : null}
        {diversityTip ? (
          <View style={twStyle("mb-3 rounded-xl bg-amber-50 border border-amber-200 p-3")}>
            <Text style={twStyle("text-sm text-amber-900")}>{diversityTip}</Text>
          </View>
        ) : null}
        <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{ep("captionOptional")}</Text>
        <TextInput
          style={twStyle("mb-4 min-h-[80px] rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
          placeholder={ep("captionPlaceholder")}
          placeholderTextColor="#9ca3af"
          value={caption}
          onChangeText={setCaption}
          multiline
        />
        <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{ep("tagsOptional")}</Text>
        <TextInput
          style={twStyle("mb-4 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
          placeholder={ep("tagsPlaceholder")}
          placeholderTextColor="#9ca3af"
          value={tagInput}
          onChangeText={setTagInput}
          autoCapitalize="none"
          autoCorrect={false}
        />
        {offerings.length > 0 ? (
          <>
            <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{ep("linkService")}</Text>
            <Text style={twStyle("mb-2 text-xs text-gray-500")}>
              {ep("linkServiceHint")}
            </Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={twStyle("mb-4 -mx-1")}>
              <TouchableOpacity
                onPress={() => setOfferingId(null)}
                style={[twStyle("rounded-full px-4 py-2 me-2"), offeringId === null ? twStyle("bg-violet-600") : twStyle("bg-gray-100")]}
              >
                <Text style={twStyle(offeringId === null ? "text-white text-sm font-medium" : "text-gray-600 text-sm")}>
                  {ep("none")}
                </Text>
              </TouchableOpacity>
              {offerings.map((o) => (
                <TouchableOpacity
                  key={o.id}
                  onPress={() => setOfferingId(o.id)}
                  style={[
                    twStyle("rounded-full px-4 py-2 me-2 max-w-[200px]"),
                    offeringId === o.id ? twStyle("bg-violet-600") : twStyle("bg-gray-100"),
                  ]}
                >
                  <Text
                    style={twStyle(offeringId === o.id ? "text-white text-sm font-medium" : "text-gray-600 text-sm")}
                    numberOfLines={1}
                  >
                    {o.title}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </>
        ) : null}
        {categories.length > 0 ? (
          <>
            <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{ep("categoryOptional")}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={twStyle("mb-4 -mx-1")}>
              <TouchableOpacity
                onPress={() => setPrimaryCategorySlug(null)}
                style={[twStyle("rounded-full px-4 py-2 me-2"), primaryCategorySlug === null ? twStyle("bg-indigo-600") : twStyle("bg-gray-100")]}
              >
                <Text style={twStyle(primaryCategorySlug === null ? "text-white text-sm font-medium" : "text-gray-600 text-sm")}>{ep("none")}</Text>
              </TouchableOpacity>
              {categories.map((c) => (
                <TouchableOpacity
                  key={c.id}
                  onPress={() => setPrimaryCategorySlug(c.slug)}
                  style={[twStyle("rounded-full px-4 py-2 me-2"), primaryCategorySlug === c.slug ? twStyle("bg-indigo-600") : twStyle("bg-gray-100")]}
                >
                  <Text style={twStyle(primaryCategorySlug === c.slug ? "text-white text-sm font-medium" : "text-gray-600 text-sm")}>{c.name}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </>
        ) : null}
        {hasVideoFirstForSound && soundCatalogEnabled ? (
          <ExploreSoundPicker
            sounds={providerSounds}
            value={soundId}
            onChange={setSoundId}
            disabled={uploading || submittingMode !== null}
            labels={soundPickerLabels}
          />
        ) : null}
        <TouchableOpacity
          onPress={() => setAlsoAddToGallery((v) => !v)}
          style={twStyle("mb-4 flex-row items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-4 py-3")}
          activeOpacity={0.8}
        >
          <View style={twStyle("flex-1 pe-3")}>
            <Text style={twStyle("text-sm font-medium text-gray-800")}>{ep("alsoAddToPortfolio")}</Text>
            <Text style={twStyle("mt-0.5 text-xs text-gray-500")}>
              {ep("alsoAddToPortfolioHint")}
            </Text>
          </View>
          <View
            style={twStyle(
              `h-6 w-11 rounded-full ${alsoAddToGallery ? "bg-violet-600" : "bg-gray-300"} items-${alsoAddToGallery ? "end" : "start"} justify-center px-0.5`,
            )}
          >
            <View style={twStyle("h-5 w-5 rounded-full bg-white shadow-sm")} />
          </View>
        </TouchableOpacity>
        <View style={twStyle("mb-2 flex-row gap-3")}>
          <View style={twStyle("flex-1")}>
            <ActionButton
              label={
                (uploading || creating) && submittingMode === "publish"
                  ? ep("publishing")
                  : ep("publish")
              }
              onPress={() => void submitPost(true)}
              loading={(uploading || creating) && submittingMode === "publish"}
              disabled={!!mediaFlow.isBusy || ((uploading || creating) && submittingMode !== "publish")}
              fullWidth
            />
          </View>
          <View style={twStyle("flex-1")}>
            <ActionButton
              label={
                (uploading || creating) && submittingMode === "draft"
                  ? ep("saving")
                  : ep("saveDraft")
              }
              onPress={() => void submitPost(false)}
              loading={(uploading || creating) && submittingMode === "draft"}
              disabled={!!mediaFlow.isBusy || ((uploading || creating) && submittingMode !== "draft")}
              variant="secondary"
              fullWidth
            />
          </View>
        </View>
        <Text style={twStyle("text-center text-xs text-gray-500")}>
          {ep("publishHint")}
        </Text>
      </BottomSheet>

      {viewPost && (
        <BottomSheet
          visible={!!viewPost && (mediaFlow.state.step === "idle" || !editMode)}
          onClose={() => !updating && !editUploading && setViewPost(null)}
          onModalHide={onPostDraftSheetHidden}
          scrollEnabled={!editOverlayCaptionScrollLock}
          title={editMode ? ep("editPostTitle") : ep("postTitle")}
          snapHeight="full"
          subtitle={
            editMode
              ? undefined
              : ep("postStats", {
                  likes: viewPost.like_count,
                  comments: viewPost.comment_count ?? 0,
                  views: typeof viewPost.view_count === "number" ? viewPost.view_count : 0,
                })
          }
        >
          {editMode ? (
            <View style={twStyle("pb-2")}>
              <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>{ep("photosAndVideos")}</Text>
              <Text style={twStyle("mb-3 text-xs text-gray-500")}>
                {ep("editMediaHint")}
              </Text>
              <View style={twStyle("mb-3 flex-row gap-2")}>
                <TouchableOpacity
                  onPress={pickMediaForEdit}
                  disabled={editMediaSlotsLeft <= 0 || editUploading || !!mediaFlow.isBusy}
                  style={twStyle(
                    `flex-1 flex-row items-center justify-center rounded-xl border-2 border-dashed border-gray-300 bg-gray-50 py-4 px-2 ${editMediaSlotsLeft <= 0 || mediaFlow.isBusy ? "opacity-50" : ""}`,
                  )}
                >
                  <Ionicons name="images-outline" size={22} color="#9ca3af" />
                  <Text style={twStyle("ms-2 text-center text-xs font-medium text-gray-600")}>{ep("library")}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={pickFromCameraForEdit}
                  disabled={editMediaSlotsLeft <= 0 || editUploading || !!mediaFlow.isBusy}
                  style={twStyle(
                    `flex-1 flex-row items-center justify-center rounded-xl border-2 border-dashed border-gray-300 bg-gray-50 py-4 px-2 ${editMediaSlotsLeft <= 0 || mediaFlow.isBusy ? "opacity-50" : ""}`,
                  )}
                >
                  <Ionicons name="camera-outline" size={22} color="#9ca3af" />
                  <Text style={twStyle("ms-2 text-center text-xs font-medium text-gray-600")}>{ep("camera")}</Text>
                </TouchableOpacity>
              </View>
              <Text style={twStyle("mb-2 text-xs text-gray-500")}>
                {ep("selectedCount", { count: editRemoteUrls.length + editLocalAssets.length })}
              </Text>
              {editRemoteUrls.length + editLocalAssets.length > 0 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={twStyle("-mx-1 mb-4")}
                >
                  {editRemoteUrls.map((url, i) => {
                    const remoteMeta = editRemoteMeta[i] as
                      | {
                          trim_start_ms?: number | null;
                          trim_end_ms?: number | null;
                          source_duration_ms?: number | null;
                          duration_ms?: number | null;
                        }
                      | undefined;
                    return (
                    <TouchableOpacity
                      key={`r-${url}-${i}`}
                      activeOpacity={0.85}
                      onPress={() => setEditOverlaySlideIndex(i)}
                      style={twStyle(
                        `me-2 h-20 w-20 overflow-hidden rounded-lg bg-gray-100 ${editOverlaySlideIndex === i ? "border-2 border-violet-600" : ""}`,
                      )}
                    >
                      {isVideoUrl(url) ? (
                        <View style={twStyle("h-full w-full")}>
                          <ExploreFeedMediaThumb uri={url} height={80} />
                          <LibraryClipRing
                            size={80}
                            trimStartMs={remoteMeta?.trim_start_ms ?? undefined}
                            trimEndMs={remoteMeta?.trim_end_ms ?? undefined}
                            sourceMs={remoteMeta?.source_duration_ms ?? remoteMeta?.duration_ms ?? undefined}
                          />
                        </View>
                      ) : (
                        <Image
                          source={{ uri: url }}
                          style={twStyle("h-full w-full") as ExpoImageStyle}
                          contentFit="cover"
                        />
                      )}
                      {visibleOverlayCount(editSlideOverlays[i]) > 0 ? (
                        <View style={twStyle("absolute bottom-1 left-1 rounded bg-violet-600 px-1")}>
                          <Text style={twStyle("text-[10px] font-medium text-white")}>Aa</Text>
                        </View>
                      ) : null}
                      <TouchableOpacity
                        onPress={() => removeEditRemote(i)}
                        style={twStyle("absolute right-1 top-1 h-6 w-6 items-center justify-center rounded-full bg-black/60")}
                        accessibilityLabel={ep("removeMediaA11y")}
                      >
                        <Ionicons name="close" size={14} color="#fff" />
                      </TouchableOpacity>
                    </TouchableOpacity>
                    );
                  })}
                  {editLocalAssets.map((asset, i) => {
                    const slideIdx = editRemoteUrls.length + i;
                    return (
                      <TouchableOpacity
                        key={`l-${asset.uri}-${i}`}
                        activeOpacity={0.85}
                        onPress={() => setEditOverlaySlideIndex(slideIdx)}
                        style={twStyle(
                          `me-2 h-20 w-20 overflow-hidden rounded-lg bg-gray-100 ${editOverlaySlideIndex === slideIdx ? "border-2 border-violet-600" : ""}`,
                        )}
                      >
                        <LocalMediaPreview asset={asset} size={80} />
                        {visibleOverlayCount(editSlideOverlays[slideIdx]) > 0 ? (
                          <View style={twStyle("absolute bottom-1 left-1 rounded bg-violet-600 px-1")}>
                            <Text style={twStyle("text-[10px] font-medium text-white")}>Aa</Text>
                          </View>
                        ) : null}
                        {isVideoAsset(asset) ? (
                          <TouchableOpacity
                            onPress={() => mediaFlow.retrim("edit", i, asset)}
                            style={twStyle("absolute left-1 top-1 h-6 w-6 items-center justify-center rounded-full bg-black/60")}
                            accessibilityLabel={ep("trimVideoTitle")}
                          >
                            <Ionicons name="cut-outline" size={13} color="#fff" />
                          </TouchableOpacity>
                        ) : null}
                        <TouchableOpacity
                          onPress={() => removeEditLocal(i)}
                          style={twStyle("absolute right-1 top-1 h-6 w-6 items-center justify-center rounded-full bg-black/60")}
                          accessibilityLabel={ep("removeNewUploadA11y")}
                        >
                          <Ionicons name="close" size={14} color="#fff" />
                        </TouchableOpacity>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              ) : null}

              {editRemoteUrls.length + editLocalAssets.length > 0 ? (
                <View style={twStyle("mb-4 rounded-xl border border-gray-200 bg-gray-50 p-3")}>
                  <Text style={twStyle("mb-1 text-sm font-medium text-gray-800")}>{ep("onMediaText")}</Text>
                  <Text style={twStyle("mb-2 text-xs text-gray-500")}>{ep("onMediaTextHint")}</Text>
                  <View style={twStyle("flex-row items-end gap-2")}>
                    <TextInput
                      style={twStyle("min-h-[44px] flex-1 rounded-lg border border-gray-200 bg-white px-3 py-2 text-base text-gray-900")}
                      placeholder={ep("onMediaTextPlaceholder")}
                      placeholderTextColor="#9ca3af"
                      value={editOverlayDraft}
                      onChangeText={(text) => {
                        setEditOverlayDraft(text);
                        const total = editRemoteUrls.length + editLocalAssets.length;
                        const idx = Math.min(editOverlaySlideIndex, total - 1);
                        if (idx < 0) return;
                        const res = applyOverlayDraftText(editSlideOverlays, idx, editOverlayActiveLayerIndex, text);
                        setEditSlideOverlays(res.next);
                        setEditOverlayActiveLayerIndex(res.activeLayerIndex);
                      }}
                    />
                    <TouchableOpacity
                      onPress={() => {
                        setEditOverlayActiveLayerIndex(-1);
                        setEditOverlayDraft("");
                      }}
                      disabled={editOverlayActiveLayerIndex < 0}
                      style={twStyle(
                        `rounded-lg bg-violet-600 px-4 py-3 ${editOverlayActiveLayerIndex < 0 ? "opacity-50" : ""}`,
                      )}
                    >
                      <Text style={twStyle("text-sm font-medium text-white")}>{ep("addTextLayer")}</Text>
                    </TouchableOpacity>
                  </View>
                  {(() => {
                    const idx = Math.min(
                      editOverlaySlideIndex,
                      editRemoteUrls.length + editLocalAssets.length - 1,
                    );
                    const layers = editSlideOverlays[idx] ?? [];
                    if (visibleOverlayCount(layers) === 0) return null;
                    const metaRow = (editRemoteMeta[idx] ?? {}) as {
                      kind?: string;
                      width?: number | null;
                      height?: number | null;
                    };
                    const isRemote = idx < editRemoteUrls.length;
                    const url = isRemote ? editRemoteUrls[idx]! : null;
                    const localAsset = !isRemote ? editLocalAssets[idx - editRemoteUrls.length] : null;
                    const isVideo = isRemote
                      ? metaRow.kind === "video" || isVideoUrl(url!)
                      : localAsset
                        ? isVideoAsset(localAsset)
                        : false;
                    const decodedKey = localAsset?.uri ?? url ?? "";
                    const decoded = !isVideo ? editPhotoDecodedByUri[decodedKey] : undefined;
                    const frame = localAsset
                      ? exploreFrameForAsset(localAsset, decoded)
                      : exploreFrameFromMediaMetaRow(metaRow, isVideo, decoded);
                    const stage = computeExploreOverlayStageSize(
                      frame.frameWidth,
                      frame.frameHeight,
                      overlayStageMaxWidth,
                      overlayStageMaxHeight,
                    );
                    const preview = isRemote ? (
                      isVideo ? (
                        <View style={{ width: stage.width, height: stage.height, backgroundColor: "#111" }}>
                          <ExpoVideoPreview
                            uri={url!}
                            style={StyleSheet.absoluteFill}
                            contentFit="contain"
                            paused
                            muted
                          />
                        </View>
                      ) : (
                        <Image
                          source={{ uri: url! }}
                          style={{ width: stage.width, height: stage.height, backgroundColor: "#111" } as ExpoImageStyle}
                          contentFit="contain"
                          onLoad={(e) => {
                            const sw = e.source.width;
                            const sh = e.source.height;
                            if (sw > 0 && sh > 0) {
                              setEditPhotoDecodedByUri((prev) => ({
                                ...prev,
                                [url!]: { width: sw, height: sh },
                              }));
                            }
                          }}
                        />
                      )
                    ) : localAsset ? (
                      <LocalMediaPreview
                        asset={localAsset}
                        width={stage.width}
                        height={stage.height}
                        composerStage
                        onDecodedPhotoSize={(size) =>
                          setEditPhotoDecodedByUri((prev) => ({ ...prev, [localAsset.uri]: size }))
                        }
                      />
                    ) : null;
                    if (!preview) return null;
                    return (
                      <ExploreSlideOverlayComposer
                        key={`${idx}-${decodedKey}`}
                        dragHint={ep("onMediaTextDragHint")}
                        frameWidth={frame.frameWidth}
                        frameHeight={frame.frameHeight}
                        frameReady={frame.known}
                        mediaKind={frame.mediaKind}
                        stageMaxWidth={overlayStageMaxWidth}
                        stageMaxHeight={overlayStageMaxHeight}
                        onGestureActive={setEditOverlayCaptionScrollLock}
                        activeLayerIndex={editOverlayActiveLayerIndex}
                        onSelectLayer={(layerIndex) => {
                          setEditOverlayActiveLayerIndex(layerIndex);
                          setEditOverlayDraft(layers[layerIndex]?.text ?? "");
                        }}
                        preview={preview}
                        overlays={layers}
                        onChangeOverlays={(next) =>
                          setEditSlideOverlays((prev) => ({ ...prev, [idx]: next }))
                        }
                      />
                    );
                  })()}
                </View>
              ) : null}

              <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{ep("caption")}</Text>
              <TextInput
                style={twStyle("mb-4 min-h-[80px] rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                placeholder={ep("captionPlaceholder")}
                placeholderTextColor="#9ca3af"
                value={editCaption}
                onChangeText={setEditCaption}
                multiline
              />
              <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{ep("tagsOptional")}</Text>
              <TextInput
                style={twStyle("mb-4 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                placeholder={ep("tagsPlaceholder")}
                placeholderTextColor="#9ca3af"
                value={editTagInput}
                onChangeText={setEditTagInput}
                autoCapitalize="none"
                autoCorrect={false}
              />
              {offerings.length > 0 ? (
                <>
                  <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{ep("linkService")}</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={twStyle("mb-4 -mx-1")}>
                    <TouchableOpacity
                      onPress={() => setEditOfferingId(null)}
                      style={[
                        twStyle("me-2 rounded-full px-4 py-2"),
                        editOfferingId === null ? twStyle("bg-violet-600") : twStyle("bg-gray-100"),
                      ]}
                    >
                      <Text
                        style={twStyle(
                          editOfferingId === null ? "text-sm font-medium text-white" : "text-sm text-gray-600",
                        )}
                      >
                        {ep("none")}
                      </Text>
                    </TouchableOpacity>
                    {offerings.map((o) => (
                      <TouchableOpacity
                        key={o.id}
                        onPress={() => setEditOfferingId(o.id)}
                        style={[
                          twStyle("me-2 max-w-[200px] rounded-full px-4 py-2"),
                          editOfferingId === o.id ? twStyle("bg-violet-600") : twStyle("bg-gray-100"),
                        ]}
                      >
                        <Text
                          style={twStyle(
                            editOfferingId === o.id ? "text-sm font-medium text-white" : "text-sm text-gray-600",
                          )}
                          numberOfLines={1}
                        >
                          {o.title}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </ScrollView>
                </>
              ) : null}
              {categories.length > 0 ? (
                <>
                  <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{ep("category")}</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={twStyle("mb-4 -mx-1")}>
                    <TouchableOpacity
                      onPress={() => setEditPrimaryCategorySlug(null)}
                      style={[
                        twStyle("me-2 rounded-full px-4 py-2"),
                        editPrimaryCategorySlug === null ? twStyle("bg-indigo-600") : twStyle("bg-gray-100"),
                      ]}
                    >
                      <Text
                        style={twStyle(
                          editPrimaryCategorySlug === null ? "text-sm font-medium text-white" : "text-sm text-gray-600",
                        )}
                      >
                        {ep("none")}
                      </Text>
                    </TouchableOpacity>
                    {categories.map((c) => (
                      <TouchableOpacity
                        key={c.id}
                        onPress={() => setEditPrimaryCategorySlug(c.slug)}
                        style={[
                          twStyle("me-2 rounded-full px-4 py-2"),
                          editPrimaryCategorySlug === c.slug ? twStyle("bg-indigo-600") : twStyle("bg-gray-100"),
                        ]}
                      >
                        <Text
                          style={twStyle(
                            editPrimaryCategorySlug === c.slug ? "text-sm font-medium text-white" : "text-sm text-gray-600",
                          )}
                        >
                          {c.name}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </ScrollView>
                </>
              ) : null}
              {hasVideoFirstInEditForSound && soundCatalogEnabled ? (
                <ExploreSoundPicker
                  sounds={providerSounds}
                  value={editSoundId}
                  onChange={setEditSoundId}
                  disabled={editUploading || editSubmittingMode !== null}
                  labels={soundPickerLabels}
                />
              ) : null}
              {hasVideoInEdit ? (
                <TouchableOpacity
                  onPress={() => setAlsoAddToGallery((v) => !v)}
                  style={twStyle("mb-4 flex-row items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-4 py-3")}
                  activeOpacity={0.8}
                >
                  <View style={twStyle("flex-1 pe-3")}>
                    <Text style={twStyle("text-sm font-medium text-gray-800")}>{ep("alsoAddToPortfolio")}</Text>
                    <Text style={twStyle("mt-0.5 text-xs text-gray-500")}>{ep("alsoAddToPortfolioHint")}</Text>
                  </View>
                  <View
                    style={twStyle(
                      `h-6 w-11 rounded-full ${alsoAddToGallery ? "bg-violet-600" : "bg-gray-300"} items-${alsoAddToGallery ? "end" : "start"} justify-center px-0.5`,
                    )}
                  >
                    <View style={twStyle("h-5 w-5 rounded-full bg-white shadow-sm")} />
                  </View>
                </TouchableOpacity>
              ) : null}
              <View style={twStyle("mb-2 flex-row gap-3")}>
                <View style={twStyle("flex-1")}>
                  <ActionButton
                    label={
                      (editUploading || updating) && editSubmittingMode === "publish"
                        ? ep("publishing")
                        : ep("publish")
                    }
                    onPress={() => void handleSaveEdit(true)}
                    loading={(editUploading || updating) && editSubmittingMode === "publish"}
                    disabled={!!mediaFlow.isBusy || ((editUploading || updating) && editSubmittingMode !== "publish")}
                    fullWidth
                  />
                </View>
                <View style={twStyle("flex-1")}>
                  <ActionButton
                    label={
                      (editUploading || updating) && editSubmittingMode === "draft"
                        ? ep("saving")
                        : ep("saveDraft")
                    }
                    onPress={() => void handleSaveEdit(false)}
                    loading={(editUploading || updating) && editSubmittingMode === "draft"}
                    disabled={!!mediaFlow.isBusy || ((editUploading || updating) && editSubmittingMode !== "draft")}
                    variant="secondary"
                    fullWidth
                  />
                </View>
              </View>
              <TouchableOpacity
                onPress={() => {
                  setEditMode(false);
                  setEditLocalAssets([]);
                  setEditSubmittingMode(null);
                  if (viewPost) {
                    setEditRemoteUrls([...(viewPost.media_urls ?? [])]);
                    setEditTagInput(
                      Array.isArray(viewPost.tags) && viewPost.tags.length ? viewPost.tags.join(", ") : "",
                    );
                    setEditOfferingId(viewPost.offering_id ?? null);
                  }
                }}
                style={twStyle("mt-2 rounded-xl border border-gray-300 py-3")}
              >
                <Text style={twStyle("text-center text-sm font-medium text-gray-700")}>{ep("cancel")}</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <>
              {(() => {
                const urls = viewPost.media_urls ?? [];
                const pageW = exploreDetailMediaWidth;
                if (urls.length === 0) return null;
                return (
                  <View
                    key={`explore-detail-media-${viewPost.id}`}
                    style={{
                      marginBottom: 16,
                      width: pageW,
                      alignSelf: "center",
                    }}
                  >
                    {/*
                      Nested horizontal ScrollView must have an explicit height; otherwise
                      aspectRatio children do not lay out and images appear blank (RN).
                      Still images use the same ExploreFeedMediaThumb as the grid — expo-image
                      with h-full/w-full inside nested ScrollViews often gets zero layout here.
                    */}
                    <ScrollView
                      horizontal
                      nestedScrollEnabled
                      pagingEnabled
                      showsHorizontalScrollIndicator={false}
                      style={{ width: pageW, height: pageW }}
                      onMomentumScrollEnd={(e) => {
                        setViewDetailMediaIndex(Math.round(e.nativeEvent.contentOffset.x / pageW));
                      }}
                    >
                      {urls.map((url, idx) => (
                        <View key={`${url}-${idx}`} style={{ width: pageW, height: pageW }}>
                          <View
                            style={{
                              width: pageW,
                              height: pageW,
                              borderRadius: 12,
                              overflow: "hidden",
                              backgroundColor: "#111111",
                            }}
                          >
                            {isVideoUrl(url) ? (
                              <ExpoVideoPreview
                                uri={url}
                                style={{ width: pageW, height: pageW }}
                                contentFit="contain"
                                nativeControls
                                loop
                                paused={viewDetailMediaIndex !== idx}
                              />
                            ) : (
                              <ExploreFeedMediaThumb
                                uri={url}
                                height={pageW}
                              />
                            )}
                            {urls.length > 1 ? (
                              <View
                                style={{
                                  position: "absolute",
                                  bottom: 10,
                                  alignSelf: "center",
                                  paddingHorizontal: 10,
                                  paddingVertical: 4,
                                  borderRadius: 12,
                                  backgroundColor: "rgba(0,0,0,0.5)",
                                }}
                                pointerEvents="none"
                              >
                                <Text style={twStyle("text-xs font-medium text-white")}>
                                  {ep("mediaPage", { current: idx + 1, total: urls.length })}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                        </View>
                      ))}
                    </ScrollView>
                  </View>
                );
              })()}
              <Text style={twStyle("mb-2 text-xs text-gray-500")}>{formatPublishedLine(viewPost, ep)}</Text>
              <ExplorePostProviderStatusChip post={viewPost} ep={ep} variant="detail" />
              {viewPost.primary_category_id ? (
                <View style={twStyle("mb-3 flex-row flex-wrap")}>
                  <View style={twStyle("rounded-full bg-indigo-50 px-2.5 py-1")}>
                    <Text style={twStyle("text-xs font-medium text-indigo-800")}>
                      {categories.find((c) => c.id === viewPost.primary_category_id)?.name ?? ep("category")}
                    </Text>
                  </View>
                </View>
              ) : null}
              {Array.isArray(viewPost.tags) && viewPost.tags.length > 0 ? (
                <View style={twStyle("mb-3 flex-row flex-wrap gap-1")}>
                  {viewPost.tags.map((t) => (
                    <View key={t} style={twStyle("rounded-full bg-gray-100 px-2 py-1")}>
                      <Text style={twStyle("text-xs font-medium text-gray-700")}>#{t}</Text>
                    </View>
                  ))}
                </View>
              ) : null}
              {viewPost.offering?.name ? (
                <View style={twStyle("mb-3 rounded-xl border border-violet-100 bg-violet-50 px-3 py-2")}>
                  <Text style={twStyle("text-xs font-semibold uppercase tracking-wide text-violet-700")}>
                    {ep("linkedService")}
                  </Text>
                  <Text style={twStyle("mt-0.5 text-sm font-medium text-violet-900")}>{viewPost.offering.name}</Text>
                  {typeof viewPost.offering.price === "number" ? (
                    <Text style={twStyle("text-xs text-violet-700")}>{ep("linkedServiceHint")}</Text>
                  ) : null}
                </View>
              ) : null}
              <Text style={twStyle("mb-3 text-sm leading-5 text-gray-700")}>
                {viewPost.caption || ep("noCaption")}
              </Text>
              {!editMode ? (
                <TouchableOpacity
                  onPress={showPostSafetyMenu}
                  style={twStyle("mb-4 flex-row items-center self-start rounded-lg border border-gray-200 bg-white px-3 py-2")}
                  accessibilityRole="button"
                  accessibilityLabel={t("customer.contentReport.reportPost")}
                >
                  <Ionicons name="ellipsis-horizontal" size={18} color="#6b7280" />
                  <Text style={twStyle("ms-2 text-sm font-medium text-gray-700")}>
                    {t("customer.explorePost.moreOptions", { defaultValue: "Post options" })}
                  </Text>
                </TouchableOpacity>
              ) : null}
              <View style={twStyle("mb-4 flex-row flex-wrap items-center gap-x-3 gap-y-2")}>
                <View
                  style={[twStyle(`rounded-full px-2.5 py-1 ${viewPost.status === "published" ? "bg-green-100" : "bg-gray-100"}`)]}
                >
                  <Text
                    style={twStyle(`text-xs font-medium ${viewPost.status === "published" ? "text-green-800" : "text-gray-600"}`)}
                  >
                    {viewPost.status === "published" ? ep("statusPublished") : ep("statusDraft")}
                  </Text>
                </View>
                <View style={twStyle("flex-row items-center gap-1")}>
                  <Ionicons name="heart-outline" size={16} color="#6b7280" />
                  <Text style={twStyle("text-xs text-gray-600")}>{viewPost.like_count ?? 0}</Text>
                </View>
                <View style={twStyle("flex-row items-center gap-1")}>
                  <Ionicons name="chatbubble-outline" size={16} color="#6b7280" />
                  <Text style={twStyle("text-xs text-gray-600")}>{viewPost.comment_count ?? 0}</Text>
                </View>
                <View style={twStyle("flex-row items-center gap-1")}>
                  <Ionicons name="eye-outline" size={16} color="#6b7280" />
                  <Text style={twStyle("text-xs text-gray-600")}>
                    {typeof viewPost.view_count === "number" ? viewPost.view_count : 0}
                  </Text>
                </View>
              </View>
              {viewPost.status === "published" ? (
                <TouchableOpacity
                  onPress={() => openPublicPost(viewPost.id)}
                  style={twStyle("mb-4 flex-row items-center justify-center rounded-xl border border-pink-200 bg-pink-50 py-3")}
                  accessibilityRole="button"
                  accessibilityLabel={ep("viewOnExploreA11y")}
                >
                  <Ionicons name="open-outline" size={18} color="#db2777" />
                  <Text style={twStyle("ms-2 text-sm font-semibold text-[#db2777]")}>{ep("viewOnExplore")}</Text>
                </TouchableOpacity>
              ) : null}
              {canCreateExplorePosts ? (
                <View style={twStyle("mb-4 flex-row gap-2")}>
                  <TouchableOpacity
                    onPress={() => enterEditMode(viewPost)}
                    style={twStyle("flex-1 flex-row items-center justify-center rounded-xl border border-gray-200 bg-white py-3")}
                  >
                    <Ionicons name="pencil-outline" size={18} color="#6366f1" />
                    <Text style={twStyle("ms-1.5 text-sm font-medium text-indigo-600")}>{ep("edit")}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => viewPost && handleDelete(viewPost)}
                    style={twStyle("flex-1 flex-row items-center justify-center rounded-xl border border-red-200 bg-red-50 py-3")}
                  >
                    <Ionicons name="trash-outline" size={18} color="#dc2626" />
                    <Text style={twStyle("ms-1.5 text-sm font-medium text-red-600")}>{ep("delete")}</Text>
                  </TouchableOpacity>
                </View>
              ) : null}

              <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{ep("comments")}</Text>
              {commentsLoading ? (
                <Text style={twStyle("mb-3 text-sm text-gray-500")}>{ep("loadingComments")}</Text>
              ) : comments.length === 0 ? (
                <Text style={twStyle("mb-3 text-sm text-gray-500")}>{ep("noComments")}</Text>
              ) : (
                <ScrollView style={twStyle("mb-3 max-h-40")} nestedScrollEnabled>
                  {comments.map((c) => (
                    <View key={c.id} style={twStyle("mb-2 flex-row items-start rounded-lg bg-gray-50 px-3 py-2")}>
                      <View style={twStyle("flex-1")}>
                        <Text style={twStyle("text-xs font-medium text-gray-700")}>
                          {c.author?.full_name ?? ep("someone")}
                        </Text>
                        <Text style={twStyle("text-sm text-gray-900")}>{c.body}</Text>
                        <Text style={twStyle("mt-0.5 text-xs text-gray-500")}>
                          {formatDateSafe(c.created_at)}
                        </Text>
                      </View>
                      <TouchableOpacity
                        onPress={() => showCommentSafetyMenu(c)}
                        style={twStyle("ms-2 p-1")}
                        accessibilityRole="button"
                        accessibilityLabel={t("customer.explorePost.moreOptions", { defaultValue: "Comment options" })}
                      >
                        <Ionicons name="ellipsis-horizontal" size={18} color="#9ca3af" />
                      </TouchableOpacity>
                    </View>
                  ))}
                </ScrollView>
              )}
              <View style={twStyle("flex-row items-end")}>
                {canComment ? (
                <>
                <TextInput
                  style={[twStyle("flex-1 rounded-xl border border-gray-200 bg-gray-50 px-4 py-2.5 text-base text-gray-900"), { marginEnd: 8 }]}
                  placeholder={ep("commentPlaceholder")}
                  placeholderTextColor="#9ca3af"
                  value={commentBody}
                  onChangeText={(t) => setCommentBody(t.slice(0, 200))}
                  maxLength={200}
                  multiline
                />
                <TouchableOpacity
                  onPress={async () => {
                    const body = commentBody.trim();
                    if (!body || !viewPost || postingComment) return;
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    const { error: err } = await postComment(
                      `/api/explore/posts/${viewPost.id}/comments`,
                      { body }
                    );
                    if (err) {
                      alertAfterSheetsHidden(ep("errorTitle"), err);
                    } else {
                      setCommentBody("");
                      refreshComments();
                      refresh();
                    }
                  }}
                  disabled={!commentBody.trim() || postingComment}
                  style={twStyle("rounded-xl bg-indigo-600 px-4 py-2.5")}
                >
                  <Text style={twStyle("text-sm font-medium text-white")}>
                    {postingComment ? ep("posting") : ep("postAction")}
                  </Text>
                </TouchableOpacity>
                </>
                ) : (
                  <View style={twStyle("flex-1 py-2")}>
                    <Text style={twStyle("text-sm text-gray-600 text-center leading-5")}>
                      {t("customer.explorePost.safetyInteractionsOff")}
                    </Text>
                    <TouchableOpacity
                      onPress={() => {
                        setViewPost(null);
                        navigateAfterSheetHidden(() => {
                          router.push(safetyControlsPath as never);
                        });
                      }}
                      style={twStyle("mt-2 self-center")}
                      accessibilityRole="button"
                    >
                      <Text style={twStyle("text-sm font-semibold text-primary")}>{openControlsLabel}</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>
              {commentBody.length > 0 && (
                <Text style={twStyle("mt-1 text-xs text-gray-500")}>{ep("commentLength", { count: commentBody.length })}</Text>
              )}
            </>
          )}
        </BottomSheet>
      )}
      {reportTarget ? (
        <ContentReportSheet
          visible
          onClose={() => setReportTarget(null)}
          targetType={reportTarget.type}
          targetId={reportTarget.id}
          title={reportTarget.title}
        />
      ) : null}
      {trimEditor ? (
        <ExploreVideoTrimEditor
          key={trimEditor.current.uri}
          visible={mediaFlow.state.step === "trim"}
          videoUri={trimEditor.current.uri}
          fullDurationMs={trimEditor.current.source_duration_ms ?? 0}
          maxClipMs={maxVideoClipMs}
          source={trimEditor.source}
          initialTrim={
            trimEditor.current.trim_start_ms != null && trimEditor.current.trim_end_ms != null
              ? {
                  trim_start_ms: trimEditor.current.trim_start_ms,
                  trim_end_ms: trimEditor.current.trim_end_ms,
                }
              : undefined
          }
          queueLabel={libraryTrimQueueLabel(mediaFlow.state)}
          onConfirm={(result) =>
            mediaFlow.dispatch({
              type: "TRIM_CONFIRM",
              trim: { trim_start_ms: result.trim_start_ms, trim_end_ms: result.trim_end_ms },
              sourceDurationMs: result.source_duration_ms,
              posterUri: result.poster_uri,
              posterWidth: result.poster_width,
              posterHeight: result.poster_height,
            })
          }
          onCancel={() => mediaFlow.dispatch({ type: "TRIM_CANCEL" })}
          onAfterHide={mediaFlow.onTrimHidden}
        />
      ) : null}
      {mediaFlow.state.step === "camera" || mediaFlow.state.step === "hidingCamera" ? (
        <ExploreCameraCaptureSheet
          visible={mediaFlow.state.step === "camera"}
          maxVideoDurationMs={maxVideoClipMs}
          initialMode={
            mediaFlow.state.step === "camera" ? mediaFlow.state.initialMode : "photo"
          }
          initialFacing={
            mediaFlow.state.step === "camera" ? mediaFlow.state.initialFacing : "front"
          }
          onClose={mediaFlow.closeCamera}
          onAfterHide={mediaFlow.onCameraHidden}
          onCapture={mediaFlow.onCaptured}
          videoCaptureEnabled={videoUploadEnabled}
        />
      ) : null}
    </ScreenContainer>
  );
}
