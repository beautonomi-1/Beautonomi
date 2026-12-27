"use client";

import React, { useEffect, useRef, useState } from "react";
import { graphemeSegments } from "@beautonomi/utils";
import { cn } from "@/lib/utils";

type Props = {
  samples: string[];
  className?: string;
  inputClassName?: string;
  active: boolean;
  paused?: boolean;
};

const TYPE_MS = 55;
const DELETE_MS = 35;
const HOLD_MS = 1200;

export function TypingPlaceholder({ samples, className, inputClassName, active, paused = false }: Props) {
  const [index, setIndex] = useState(0);
  const [text, setText] = useState("");
  const [reducedMotion, setReducedMotion] = useState(false);
  const [composing, setComposing] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const pausedRef = useRef(false);
  const samplesKey = samples.join("\u0001");

  pausedRef.current = paused || composing;

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const fn = () => setReducedMotion(mq.matches);
    mq.addEventListener("change", fn);
    return () => mq.removeEventListener("change", fn);
  }, []);

  useEffect(() => {
    const root = rootRef.current;
    const input = root?.parentElement?.querySelector("input, textarea");
    if (!input) return;
    const onStart = () => setComposing(true);
    const onEnd = () => setComposing(false);
    input.addEventListener("compositionstart", onStart);
    input.addEventListener("compositionend", onEnd);
    return () => {
      input.removeEventListener("compositionstart", onStart);
      input.removeEventListener("compositionend", onEnd);
    };
  }, [active]);

  useEffect(() => {
    setIndex(0);
    setText("");
  }, [samplesKey]);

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
    let timer: number | undefined;
    let typed = 0;
    let deleting = false;
    const isLast = index >= samples.length - 1;

    const schedule = (fn: () => void, ms: number) => {
      timer = window.setTimeout(fn, ms);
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
      if (timer != null) window.clearTimeout(timer);
    };
  }, [active, index, reducedMotion, sample, samplesKey, samples.length]);

  if (!active) return null;

  return (
    <span
      ref={rootRef}
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 flex items-center truncate text-start text-gray-400",
        inputClassName,
        className,
      )}
    >
      {text}
      {!reducedMotion ? <span className="nl-search-caret ms-0.5 inline-block h-[1em] w-px bg-gray-400" /> : null}
    </span>
  );
}
