import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, act } from "@testing-library/react";
import { TypingPlaceholder } from "../typing-placeholder";

describe("TypingPlaceholder", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  it("types the first sample grapheme by grapheme", () => {
    const { container } = render(
      <div>
        <input />
        <TypingPlaceholder samples={["Nails near me"]} active />
      </div>,
    );
    expect(container.textContent).toBe("");
    act(() => {
      vi.advanceTimersByTime(55);
    });
    expect(container.textContent).toContain("N");
    act(() => {
      vi.advanceTimersByTime(55 * 20);
    });
    expect(container.textContent).toContain("Nails near me");
  });

  it("shows static text and no caret when reduced motion is preferred", () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const { container } = render(
      <div>
        <input />
        <TypingPlaceholder samples={["Braids near me tomorrow morning"]} active />
      </div>,
    );
    expect(container.textContent).toContain("Braids near me tomorrow morning");
    expect(container.querySelector(".nl-search-caret")).toBeNull();
  });
});
