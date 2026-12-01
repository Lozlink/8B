"use client";

import { useState } from "react";
import { Button, Field, Notice, inputClass } from "@/components/ui";
import { linkIntent } from "@/lib/client/music-view";

interface LinkFieldProps {
  label: string;
  /** "add": queue a video or set a playlist. "house": playlists only. */
  mode: "add" | "house";
  placeholder?: string;
  /** Resolve true on success; the field clears. */
  onQueue?: (link: string) => Promise<boolean>;
  onHouse: (link: string) => Promise<boolean>;
  busy: boolean;
}

export function LinkField({ label, mode, placeholder = "youtube.com/watch?v=…", onQueue, onHouse, busy }: LinkFieldProps) {
  const [value, setValue] = useState("");
  const intent = linkIntent(value);
  const link = value.trim();

  const canQueue = mode === "add" && (intent.kind === "video" || intent.kind === "both");
  const canHouse = intent.kind === "playlist" || intent.kind === "both";

  let hint: string | null = null;
  if (intent.kind === "invalid") hint = "That doesn't look like a YouTube link.";
  else if (intent.kind === "mix") hint = "Mixes can't be the house playlist. Use a regular playlist.";
  else if (mode === "house" && intent.kind === "video") hint = "That's a single video. Paste a playlist link.";
  else if (mode === "add" && intent.kind === "empty") hint = "Paste a video or playlist link.";

  const go = async (fn: (l: string) => Promise<boolean>) => {
    if (await fn(link)) setValue("");
  };

  return (
    <div className="flex flex-col gap-3">
      <Field label={label}>
        <input
          type="url"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className={inputClass}
          value={value}
          placeholder={placeholder}
          onChange={(e) => setValue(e.target.value)}
        />
      </Field>
      {hint && intent.kind !== "empty" ? <Notice tone="info">{hint}</Notice> : null}
      {hint && intent.kind === "empty" ? <p className="text-sm text-muted">{hint}</p> : null}
      <div className="flex flex-wrap gap-3">
        {mode === "add" ? (
          <Button variant="primary" disabled={!canQueue || busy} onClick={() => onQueue && void go(onQueue)}>
            Add to queue
          </Button>
        ) : null}
        {mode === "add" ? (
          canHouse ? (
            <Button disabled={busy} onClick={() => void go(onHouse)}>
              Use as house playlist
            </Button>
          ) : null
        ) : (
          <Button variant="primary" disabled={!canHouse || busy} onClick={() => void go(onHouse)}>
            Use as house playlist
          </Button>
        )}
      </div>
    </div>
  );
}
