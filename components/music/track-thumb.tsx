"use client";

import Image from "next/image";
import { useState } from "react";
import { thumbnailUrl } from "@/lib/domain/youtube";

/** A fixed 16:9 box. The picture is dropped if it fails to load; the title always sits beside it. */
export function TrackThumb({ videoId, className = "w-28" }: { videoId: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className={`relative aspect-video shrink-0 overflow-hidden rounded-lg bg-surface-2 ${className}`}>
      {failed ? null : (
        <Image
          src={thumbnailUrl(videoId)}
          alt=""
          fill
          unoptimized
          sizes="(min-width: 640px) 320px, 160px"
          onError={() => setFailed(true)}
          className="object-cover"
        />
      )}
    </div>
  );
}
