"use client";

import { AddMusic } from "@/components/music/add-music";
import { HouseCard } from "@/components/music/house-card";
import { NowPlaying } from "@/components/music/now-playing";
import { PlayerCard } from "@/components/music/player-card";
import { QueueCard } from "@/components/music/queue-card";
import { RequestsCard } from "@/components/music/requests-card";
import { RecentCard } from "@/components/music/recent-card";
import { Spinner } from "@/components/ui";
import { useMusic } from "@/lib/client/music-context";

export function MusicView() {
  const { tv, accept, clockOffsetMs } = useMusic();

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <h1 className="text-2xl font-bold">Music</h1>
      {!tv ? (
        <Spinner />
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-4">
            <RequestsCard tv={tv} onTv={accept} />
            <NowPlaying tv={tv} offsetMs={clockOffsetMs} onTv={accept} />
            <QueueCard tv={tv} onTv={accept} />
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            <PlayerCard tv={tv} onTv={accept} />
            <AddMusic tv={tv} onTv={accept} />
            <HouseCard tv={tv} onTv={accept} />
            <RecentCard tv={tv} onTv={accept} />
          </div>
        </div>
      )}
    </div>
  );
}
