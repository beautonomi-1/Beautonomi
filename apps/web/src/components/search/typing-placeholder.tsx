"use client";

import React, { useEffect, useMemo, useState } from "react";
import { graphemeSegments } from "@beautonomi/utils";
import { cn } from "@/lib/utils";

type Props = {
  samples: string[];
  className?: string;
  inputClassName?: string;
  active: boolean;
};

export function TypingPlaceholder({ samples, className, inputClassName, active }: Props) {
  const [index, setIndex] = useState(0);
  const [text, setText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const fn = () => setReducedMotion(mq.matches);
    mq.addEventListener("change", fn);
    return () => mq.removeEventListener("change", fn);
  }, []);

  const sample = samples[index % samples.length] ?? "";

  useEffect(() => {
    if (!active || reducedMotion) {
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
          window.setTimeout(() => setDeleting(true), 1200);
          return;
        }
      }
    };
    const id = window.setInterval(tick, deleting ? 35 : 55);
    return () => window.clearInterval(id);
  }, [active, deleting, reducedMotion, sample, samples.length]);

  if (!active) return null;

  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 flex items-center truncate text-gray-400",
        inputClassName,
        className,
      )}
    >
      {text}
      {!reducedMotion ? <span className="ms-0.5 inline-block h-[1em] w-px animate-pulse bg-gray-400" /> : null}
    </span>
  );
}