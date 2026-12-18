import { useEffect, useRef } from "react";
import { StyleProp, View, ViewStyle } from "react-native";
import { VideoView, type VideoPlayer } from "expo-video";
import type { ExplorePlaybackTrimWindow } from "@/lib/explore-video-playback-trim";
import { useExploreTrimLoop } from "@/hooks/useExploreTrimLoop";
import { useSafeVideoPlayer } from "@/hooks/useSafeVideoPlayer";
import { runVideoPlayer, withVideoPlayer } from "@/lib/video-player-access";

type ContentFit = "cover" | "contain" | "fill";

type ExpoVideoPreviewProps = {
  uri: string;
  style?: StyleProp<ViewStyle>;
  contentFit?: ContentFit;
  nativeControls?: boolean;
  loop?: boolean;
  /** When true, playback is paused (e.g. off-screen carousel slide). */
  paused?: boolean;
  muted?: boolean;
  /** Client trim window while waiting for encoded playback. */
  playbackTrim?: ExplorePlaybackTrimWindow | null;
  /** Fired ~5×/s while playing (for timed on-media text overlays). */
  onPlaybackTimeUpdate?: (timeMs: number) => void;
  onPlayingChange?: (playing: boolean) => void;
};

export function ExpoVideoPreview({
  uri,
  style,
  contentFit = "cover",
  nativeControls = false,
  loop = false,
  paused = true,
  muted = false,
  playbackTrim = null,
  onPlaybackTimeUpdate,
  onPlayingChange,
}: ExpoVideoPreviewProps) {
  const trimStartMs = playbackTrim?.trim_start_ms ?? null;
  const trimEndMs = playbackTrim?.trim_end_ms ?? null;
  const hasTrim = trimStartMs != null && trimEndMs != null;
  const playerRef = useRef<VideoPlayer | null>(null);
  useEffect(() => {
    return () => {
      const current = playerRef.current;
      if (!current) return;
      runVideoPlayer(() => {
        current.pause();
      });
    };
  }, []);

  const player = useSafeVideoPlayer(uri, (p) => {
    p.loop = hasTrim ? false : loop;
    p.muted = muted;
    if (paused) {
      p.pause();
    } else {
      p.play();
    }
  });
  playerRef.current = player;

  useExploreTrimLoop(player, trimStartMs, trimEndMs, !paused);

  useEffect(() => {
    if (!onPlayingChange || !player) return;
    const sub = withVideoPlayer(
      () => player.addListener("playingChange", ({ isPlaying }) => onPlayingChange(isPlaying)),
      null,
    );
    return () => {
      if (sub) runVideoPlayer(() => sub.remove());
    };
  }, [onPlayingChange, player]);

  useEffect(() => {
    if (!player) return;
    runVideoPlayer(() => {
      player.muted = muted;
      if (paused) {
        player.pause();
      } else {
        player.play();
      }
    });
  }, [paused, muted, player]);

  useEffect(() => {
    if (!player || paused || !onPlaybackTimeUpdate) return;
    const timer = setInterval(() => {
      const ms = withVideoPlayer(() => Math.floor((player.currentTime || 0) * 1000), null);
      if (ms == null) return;
      onPlaybackTimeUpdate(trimStartMs != null ? Math.max(0, ms - trimStartMs) : ms);
    }, 200);
    return () => clearInterval(timer);
  }, [paused, player, onPlaybackTimeUpdate, trimStartMs]);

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
