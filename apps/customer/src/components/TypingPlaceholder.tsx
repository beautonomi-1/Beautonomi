import { useEffect, useState } from "react";
import { View, Text } from "react-native";
import { graphemeSegments } from "@beautonomi/utils";
import { Colors } from "@/constants/colors";

type Props = {
  samples: string[];
  active: boolean;
};

export function TypingPlaceholder({ samples, active }: Props) {
  const [index, setIndex] = useState(0);
  const [text, setText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    setReducedMotion(false);
  }, []);

  const sample = samples[index % samples.length] ?? "";

  useEffect(() => {
    if (!active) return;
    if (reducedMotion) {
      setText(sample);
      return;
    }
    const graphemes = graphemeSegments(sample);
    let i = deleting ? graphemes.length : 0;
    const tick = () => {
      if (deleting) {
        i = Math.max(0, i - 2);
        setText(graphemes.slice(0, i).join(""));
        if (i === 0) {
          setDeleting(false);
          setIndex((x) => (x + 1 >= samples.length ? x : x + 1));
        }
      } else {
        i = Math.min(graphemes.length, i + 1);
        setText(graphemes.slice(0, i).join(""));
        if (i >= graphemes.length) {
          setTimeout(() => setDeleting(true), 1200);
          return;
        }
      }
    };
    const id = setInterval(tick, deleting ? 35 : 55);
    return () => clearInterval(id);
  }, [active, deleting, reducedMotion, sample, samples.length]);

  if (!active) return null;

  return (
    <View pointerEvents="none" style={{ position: "absolute", left: 16, right: 16, top: 12, bottom: 12, justifyContent: "center" }}>
      <Text style={{ fontSize: 16, color: Colors.gray[400] }} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}