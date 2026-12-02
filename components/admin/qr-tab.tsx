"use client";

import { useMemo, useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui";
import { api } from "@/lib/client/api";
import { errorMessage } from "@/lib/client/errors";
import { qrMatrix } from "@/lib/client/qr";
import { buildQrPdf, cardSpecs, matrixRects, QUIET_ZONE, qrPdfFilename, sharePdf } from "@/lib/client/qr-pdf";
import { songsQrUrl, tableQrUrl } from "@/lib/site/qr";
import type { TabProps } from "./shared";

type QrTable = TabProps["state"]["tables"][number];

/** The code as inline SVG, from the same matrix and rectangles the PDF uses. White, black, 4-module quiet zone. */
function QrSvg({ url, label, size = 140 }: { url: string; label: string; size?: number }) {
  const { n, d } = useMemo(() => {
    const m = qrMatrix(url);
    const path = matrixRects(m)
      .map((r) => `M${r.x + QUIET_ZONE} ${r.y + QUIET_ZONE}h${r.w}v${r.h}h-${r.w}z`)
      .join("");
    return { n: m.length + QUIET_ZONE * 2, d: path };
  }, [url]);
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${n} ${n}`} width={size} height={size} shapeRendering="crispEdges" className="shrink-0 rounded-lg bg-white">
      <path d={d} fill="#000" />
    </svg>
  );
}

function QrCard({ title, url, dim, action }: { title: string; url: string; dim?: boolean; action?: React.ReactNode }) {
  return (
    <li className={`flex flex-col items-center gap-3 rounded-2xl border border-line bg-surface p-4 ${dim ? "opacity-60" : ""}`}>
      <h3 className="text-lg font-semibold">{title}</h3>
      <QrSvg url={url} label={`QR code for ${title}`} />
      <p className="max-w-full break-all text-center text-xs text-muted">{url}</p>
      {action}
    </li>
  );
}

export function QrTab({ state, reload, onError }: TabProps) {
  const toast = useToast();
  const [renew, setRenew] = useState<QrTable | null>(null);
  const [busy, setBusy] = useState(false);
  const tables = state.tables.slice().sort((a, b) => Number(b.active) - Number(a.active) || a.sortOrder - b.sortOrder);

  const download = async () => {
    setBusy(true);
    try {
      const res = await fetch("/brand/logo.png");
      if (!res.ok) throw new Error("Couldn't load the logo.");
      const logoPng = new Uint8Array(await res.arrayBuffer());
      const bytes = await buildQrPdf({ cards: cardSpecs(state.tables), logoPng });
      const result = await sharePdf(bytes, qrPdfFilename(new Date().toISOString().slice(0, 10)));
      if (result === "downloaded") toast.show("PDF downloaded.", "info");
    } catch (e) {
      toast.show(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">QR codes</h2>
        <Button variant="primary" disabled={busy} onClick={() => void download()}>
          {busy ? "Making PDF…" : "Download PDF"}
        </Button>
      </div>
      <p className="text-sm text-muted">
        The PDF has a card for each active table, then a page of song request cards. A new code stops the old print working, so print it again.
      </p>
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <QrCard title="Song requests (no table)" url={songsQrUrl} />
        {tables.map((t) => (
          <QrCard
            key={t.id}
            title={t.active ? t.name : `${t.name} (inactive)`}
            url={tableQrUrl(t.publicToken)}
            dim={!t.active}
            action={<Button onClick={() => setRenew(t)}>New code</Button>}
          />
        ))}
      </ul>

      {renew ? (
        <ActionDialog
          title={`New code for ${renew.name}`}
          description={`The code printed for ${renew.name} stops working straight away. Print the new one and put it on the table.`}
          submitLabel="New code"
          danger
          onClose={() => setRenew(null)}
          onError={onError}
          onSubmit={async ({ reason }) => {
            await api.adminNewTableQr(renew.id, reason);
            await reload();
          }}
        />
      ) : null}
    </div>
  );
}
