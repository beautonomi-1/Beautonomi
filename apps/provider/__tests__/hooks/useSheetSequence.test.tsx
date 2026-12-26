import { renderHook, act } from "@testing-library/react-native";
import { useSheetSequence } from "@/hooks/useSheetSequence";

describe("useSheetSequence", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("opens the child only after the parent hide callback", () => {
    const { result } = renderHook(() => useSheetSequence());
    const openChild = jest.fn();
    act(() => {
      result.current.openChildAfterParentHidden(openChild);
    });
    expect(result.current.parentSuppressed).toBe(true);
    expect(openChild).not.toHaveBeenCalled();
    act(() => {
      result.current.onParentHidden();
    });
    expect(openChild).toHaveBeenCalledTimes(1);
  });

  it("reopens the parent only after the child hide callback", () => {
    const { result } = renderHook(() => useSheetSequence());
    act(() => {
      result.current.openChildAfterParentHidden(() => {});
      result.current.onParentHidden();
      result.current.closeChildThenReopenParent();
    });
    expect(result.current.parentSuppressed).toBe(true);
    act(() => {
      result.current.onChildHidden();
    });
    expect(result.current.parentSuppressed).toBe(false);
  });

  it("reset clears suppression so a restored parent can show again", () => {
    const { result } = renderHook(() => useSheetSequence());
    act(() => {
      result.current.openChildAfterParentHidden(() => {});
    });
    expect(result.current.parentSuppressed).toBe(true);
    act(() => {
      result.current.reset();
    });
    expect(result.current.parentSuppressed).toBe(false);
  });
});