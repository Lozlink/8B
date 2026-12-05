"use client";

import type { ReactNode } from "react";
import type { CompDTO } from "@/lib/domain/types";

/** What every section of the comp page is handed. */
export interface CompCtx {
  comp: CompDTO;
  /** The venue's time zone. */
  tz: string;
  /**
   * Runs a comp POST under `key` (one button's busy state) and shows the CompDTO it answers with.
   * Undefined when it failed: the error has been shown, and a 409 refetches the comp.
   * `onError` sees the error first; return true when it handled it.
   */
  act: (key: string, fn: () => Promise<CompDTO>, onError?: (e: unknown) => boolean) => Promise<CompDTO | undefined>;
  /** That key's request is on its way. */
  inFlight: (key: string) => boolean;
  /** Any comp request is on its way. */
  anyInFlight: boolean;
  /** Show a CompDTO from a request made elsewhere (a dialog). */
  accept: (dto: CompDTO) => void;
  /** Open a bill in the charge sheet. */
  openBill: (sessionId: string) => void;
  /** Ask the server for the comp now (after a 409: someone else moved it on). */
  refresh: () => Promise<void>;
}

export function CompSection({
  id,
  title,
  aside,
  children,
}: {
  id: string;
  title: string;
  /** Next to the title: a count, a button. */
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={id} className="text-xl font-bold">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** A small heading inside a section. */
export function SubHeading({ children }: { children: ReactNode }) {
  return <h3 className="text-base font-semibold text-muted">{children}</h3>;
}
