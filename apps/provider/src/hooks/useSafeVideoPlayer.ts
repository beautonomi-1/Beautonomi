import { useEffect, useRef, useState } from "react";
import { createVideoPlayer, type VideoPlayer, type VideoSource } from "expo-video";
import { isReleasedVideoPlayerError, runVideoPlayer } from "@/lib/video-player-access";

/**
 * expo-video releases the previous player in the same commit that can still
 * attach it to VideoView. On Android that throws ERR_USING_RELEASED_SHARED_OBJECT.
 * This hook hides the view as soon as the source changes, then releases the old
 * player on a later frame.
 */
export function useSafeVideoPlayer(
  source: VideoSource,
  setup?: (player: VideoPlayer) => void,
): VideoPlayer | null {
  const setupRef = useRef(setup);
  setupRef.current = setup;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const key = videoSourceKey(source);
  const [bound, setBound] = useState<{ key: string; player: VideoPlayer } | null>(null);

  useEffect(() => {
    if (!key) {
      setBound(null);
      return;
    }
    const next = createVideoPlayer(sourceRef.current);
    try {
      setupRef.current?.(next);
    } catch (error) {
      if (!isReleasedVideoPlayerError(error)) {
        runVideoPlayer(() => next.release());
        throw error;
      }
    }
    setBound({ key, player: next });
    return () => {
      setBound((current) => (current?.player === next ? null : current));
      const pending = next;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          runVideoPlayer(() => pending.release());
        });
      });
    };
  }, [key]);

  return bound && bound.key === key ? bound.player : null;
}

function videoSourceKey(source: VideoSource): string {
  if (typeof source === "string") return source.trim();
  if (typeof source === "number") return `asset:${source}`;
  if (source && typeof source.uri === "string" && source.uri.trim()) return source.uri.trim();
  if (source && typeof source.assetId === "number") return `asset:${source.assetId}`;
  return "";
}
