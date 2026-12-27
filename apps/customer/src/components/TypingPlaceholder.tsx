import { useEffect, useRef, useState } from "react";
import { View, Text, Animated, I18nManager, type StyleProp, type ViewStyle, type TextStyle } from "react-native";
import { graphemeSegments } from "@beautonomi/utils";
import { Colors } from "@/constants/colors";
import { useReduceMotion } from "@/components/image-crop/useReduceMotion";

type Props = {
  samples: string[];
  active: boolean;
  paused?: boolean;
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
};

const TYPE_MS = 55;
const DELETE_MS = 35;
const HOLD_MS = 1200;

export function TypingPlaceholder({ samples, active, paused = false, style, textStyle }: Props) {
  const [index, setIndex] = useState(0);
  const [text, setText] = useState("");
  const reducedMotion = useReduceMotion();
  const pausedRef = useRef(paused);
  const caret = useRef(new Animated.Value(1)).current;
  const samplesKey = samples.join("\u0001");

  pausedRef.current = paused;

  useEffect(() => {
    setIndex(0);
    setText("");
  }, [samplesKey]);

  useEffect(() => {
    if (!active || reducedMotion) {
      caret.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(caret, { toValue: 1, duration: 0, useNativeDriver: true }),
        Animated.delay(500),
        Animated.timing(caret, { toValue: 0, duration: 0, useNativeDriver: true }),
        Animated.delay(500),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [active, caret, reducedMotion]);

  const sample = samples[index] ?? samples[0] ?? "";

  useEffect(() => {
    if (!active) return;
    if (reducedMotion) {
      setText(samples[0] ?? "");
      return;
    }
    if (!sample) {
      setText("");
      return;
    }

    const graphemes = graphemeSegments(sample);
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let typed = 0;
    let deleting = false;
    const isLast = index >= samples.length - 1;

    const schedule = (fn: () => void, ms: number) => {
      timer = setTimeout(fn, ms);
    };

    const tick = () => {
      if (cancelled) return;
      if (pausedRef.current) {
        schedule(tick, 80);
        return;
      }
      if (!deleting) {
        typed = Math.min(graphemes.length, typed + 1);
        setText(graphemes.slice(0, typed).join(""));
        if (typed >= graphemes.length) {
          if (isLast) return;
          schedule(() => {
            if (cancelled) return;
            deleting = true;
            tick();
          }, HOLD_MS);
          return;
        }
        schedule(tick, TYPE_MS);
        return;
      }
      typed = Math.max(0, typed - 2);
      setText(graphemes.slice(0, typed).join(""));
      if (typed === 0) {
        setIndex((x) => (x + 1 >= samples.length ? x : x + 1));
        return;
      }
      schedule(tick, DELETE_MS);
    };

    typed = 0;
    setText("");
    schedule(tick, TYPE_MS);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [active, index, reducedMotion, sample, samplesKey, samples.length]);

  if (!active) return null;

  return (
    <View
      pointerEvents="none"
      importantForAccessibility="no"
      accessibilityElementsHidden
      style={[
        {
          position: "absolute",
          left: 16,
          right: 16,
          top: 12,
          bottom: 12,
          justifyContent: "center",
          flexDirection: I18nManager.isRTL ? "row-reverse" : "row",
          alignItems: "center",
        },
        style,
      ]}
    >
      <Text style={[{ fontSize: 16, color: Colors.gray[400], flexShrink: 1 }, textStyle]} numberOfLines={1}>
        {text}
      </Text>
      {!reducedMotion ? (
        <Animated.View
          style={{
            width: 1,
            height: 16,
            marginStart: 2,
            backgroundColor: Colors.gray[400],
            opacity: caret,
          }}
        />
      ) : null}
    </View>
  );
}
