"use client";

import { useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { LinkField } from "@/components/music/link-field";
import { Button } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useAction } from "@/lib/client/use-action";
import type { TvDTO } from "@/lib/domain/types";
import { playlistUrl } from "@/lib/domain/youtube";

export function HouseCard({ tv, onTv }: { tv: TvDTO; onTv: (tv: TvDTO) => void }) {
  const { run, pending } = useAction();
  const [changing, setChanging] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const house = tv.house;

  const setHouse = async (link: string): Promise<boolean> => {
    const r = await run(() => api.tvHouse(link), { refetch: false });
    if (r) {
      onTv(r);
      setChanging(false);
    }
    return Boolean(r);
  };

  return (
    <section aria-labelledby="house-h" className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <h2 id="house-h" className="text-xl font-bold">
        House playlist
      </h2>
      {house ? (
        <>
          <a
            href={playlistUrl(house.playlistId)}
            target="_blank"
            rel="noopener noreferrer"
            className="break-words text-base font-semibold text-info underline underline-offset-2"
          >
            {house.title ?? "Open playlist on YouTube"}
          </a>
          <p className="text-sm text-muted">Plays when the queue is empty.</p>
          {changing ? (
            <>
              <LinkField label="New playlist link" mode="house" placeholder="youtube.com/playlist?list=…" busy={pending} onHouse={setHouse} />
              <div>
                <Button variant="ghost" onClick={() => setChanging(false)}>
                  Cancel
                </Button>
              </div>
            </>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => setChanging(true)}>Change</Button>
              <Button variant="ghost" onClick={() => setConfirmRemove(true)}>
                Remove
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          <p className="text-base text-muted">A playlist that plays whenever the queue is empty.</p>
          <LinkField label="Playlist link" mode="house" placeholder="youtube.com/playlist?list=…" busy={pending} onHouse={setHouse} />
        </>
      )}

      {confirmRemove ? (
        <ActionDialog
          title="Remove the house playlist?"
          description="The music stops when the queue is empty."
          noReason
          danger
          submitLabel="Remove"
          onClose={() => setConfirmRemove(false)}
          onSubmit={async () => {
            onTv(await api.tvHouse(null));
          }}
        />
      ) : null}
    </section>
  );
}
