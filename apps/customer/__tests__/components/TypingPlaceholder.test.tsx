import React from "react";
import { render, act, waitFor } from "@testing-library/react-native";
import { AccessibilityInfo } from "react-native";
import { TypingPlaceholder } from "@/components/TypingPlaceholder";

const hidden = { includeHiddenElements: true } as const;

describe("TypingPlaceholder", () => {
  beforeEach(() => {
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("renders nothing when inactive", () => {
    const { toJSON } = render(<TypingPlaceholder samples={["Nails near me"]} active={false} />);
    expect(toJSON()).toBeNull();
  });

  it("shows the first sample immediately when reduce motion is on", async () => {
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    const { getByText } = render(
      <TypingPlaceholder samples={["Lashes at home"]} active />,
    );
    await waitFor(() => {
      expect(getByText("Lashes at home", hidden)).toBeTruthy();
    });
  });

  it("types graphemes while active", async () => {
    const { getByText } = render(
      <TypingPlaceholder samples={["Nails near me"]} active />,
    );
    await waitFor(() => {
      expect(getByText("Nails near me", hidden)).toBeTruthy();
    });
  });
});
