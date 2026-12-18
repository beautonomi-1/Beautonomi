import { useEffect } from "react";
import { StyleProp, View, ViewStyle } from "react-native";
import { VideoView } from "expo-video";
import { useSafeVideoPlayer } from "@/hooks/useSafeVideoPlayer";
import { runVideoPlayer } from "@/lib/video-player-access";

type ContentFit = "cover" | "contain" | "fill";

type ExpoVideoPreviewProps = {
  uri: string;
  style?: StyleProp<ViewStyle>;
  contentFit?: ContentFit;
  nativeControls?: boolean;
  loop?: boolean;
  paused?: boolean;
  muted?: boolean;
  /** Seek once when the source loads (e.g. trim start for thumbnails). */
  startAtMs?: number;
};

export function ExpoVideoPreview({
  uri,
  style,
  contentFit = "cover",
  nativeControls = false,
  loop = false,
  paused = true,
  muted = false,
  startAtMs,
}: ExpoVideoPreviewProps) {
  const player = useSafeVideoPlayer(uri, (p) => {
    p.loop = loop;
    p.muted = muted;
    if (paused) {
      p.pause();
    } else {
      p.play();
    }
  });

  useEffect(() => {
    if (!player || startAtMs == null || !Number.isFinite(startAtMs)) return;
    runVideoPlayer(() => {
      player.currentTime = startAtMs / 1000;
      player.pause();
    });
  }, [startAtMs, player]);

  useEffect(() => {
    if (!player) return;
    runVideoPlayer(() => {
      if (paused) {
        player.pause();
      } else {
        player.play();
      }
    });
  }, [paused, player]);

  if (!player) return <View style={style} />;

  return (
    <VideoView
      player={player}
      style={style}
      nativeControls={nativeControls}
      contentFit={contentFit}
    />
  );
}
