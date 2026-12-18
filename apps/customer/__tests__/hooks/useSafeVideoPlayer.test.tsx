import { act, renderHook } from "@testing-library/react-native";
import { useSafeVideoPlayer } from "@/hooks/useSafeVideoPlayer";

const mockCreateVideoPlayer = jest.fn();

jest.mock("expo-video", () => ({
  createVideoPlayer: (...args: unknown[]) => mockCreateVideoPlayer(...args),
}));

function player(id: string) {
  return { id, release: jest.fn() };
}

function flushFrames() {
  const queued: FrameRequestCallback[] = [];
  const original = global.requestAnimationFrame;
  global.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    queued.push(cb);
    return queued.length;
  }) as typeof requestAnimationFrame;
  return {
    flushTwice() {
      act(() => {
        const first = queued.splice(0);
        first.forEach((cb) => cb(0));
      });
      act(() => {
        const second = queued.splice(0);
        second.forEach((cb) => cb(0));
      });
    },
    restore() {
      global.requestAnimationFrame = original;
    },
  };
}

describe("useSafeVideoPlayer", () => {
  beforeEach(() => {
    mockCreateVideoPlayer.mockReset();
  });

  it("does not create a player for an empty source", () => {
    const { result } = renderHook(() => useSafeVideoPlayer("  "));
    expect(result.current).toBeNull();
    expect(mockCreateVideoPlayer).not.toHaveBeenCalled();
  });

  it("detaches the view before releasing the previous player when the source changes", () => {
    const first = player("a");
    const second = player("b");
    mockCreateVideoPlayer.mockImplementation((source: string) => (source === "a" ? first : second));
    const frames = flushFrames();
    const seen: unknown[] = [];
    const { rerender, unmount } = renderHook(
      ({ src }: { src: string }) => {
        const current = useSafeVideoPlayer(src);
        seen.push(current);
        return current;
      },
      { initialProps: { src: "a" } },
    );

    expect(seen).toEqual([null, first]);
    seen.length = 0;
    rerender({ src: "b" });
    expect(seen[0]).toBeNull();
    expect(seen[seen.length - 1]).toBe(second);
    expect(first.release).not.toHaveBeenCalled();

    frames.flushTwice();
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(second.release).not.toHaveBeenCalled();
    unmount();
    frames.flushTwice();
    expect(second.release).toHaveBeenCalledTimes(1);
    frames.restore();
  });
});
