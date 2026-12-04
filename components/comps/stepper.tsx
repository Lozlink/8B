"use client";

import { Button } from "@/components/ui";

interface Props {
  /** What the number is, for screen readers: "Race to", "Frames for Jo". */
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (n: number) => void;
  disabled?: boolean;
}

/** − n + with 48px buttons. The number can only move within min…max, so it is always valid. */
export function Stepper({ label, value, min, max, onChange, disabled = false }: Props) {
  return (
    <div role="group" aria-label={label} className="flex items-center gap-2">
      <Button
        aria-label={`${label}: one less`}
        className="w-12 px-0"
        disabled={disabled || value <= min}
        onClick={() => onChange(Math.max(min, value - 1))}
      >
        <span aria-hidden className="text-2xl leading-none">
          −
        </span>
      </Button>
      <output aria-live="polite" className={`min-w-10 text-center text-2xl font-semibold tabular-nums ${disabled ? "text-muted" : ""}`}>
        {value}
      </output>
      <Button
        aria-label={`${label}: one more`}
        className="w-12 px-0"
        disabled={disabled || value >= max}
        onClick={() => onChange(Math.min(max, value + 1))}
      >
        <span aria-hidden className="text-2xl leading-none">
          +
        </span>
      </Button>
    </div>
  );
}
