"use client";

import { Container } from "@/components/site/container";
import { SiteLink } from "@/components/site/site-link";
import { compCopy } from "@/lib/site/content";

/** The comp couldn't be read (the database didn't answer). Plain, with a way to try again. */
export default function CompError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <Container className="py-28 sm:py-40">
      <div role="alert">
        <h1 className="text-4xl font-black tracking-tight sm:text-6xl">{compCopy.errorHeading}</h1>
        <p className="mt-5 max-w-md text-lg text-muted">{compCopy.errorLead}</p>
      </div>
      <div className="mt-9 flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => retry()}
          className="inline-flex min-h-12 items-center rounded-lg bg-brand px-6 text-base font-bold text-on-brand transition-colors hover:bg-brand-dark"
        >
          {compCopy.retry}
        </button>
        <SiteLink
          href="/comps"
          className="inline-flex min-h-12 items-center rounded-lg border-2 border-chalk/25 px-6 text-base font-bold text-chalk transition-colors hover:border-brand"
        >
          {compCopy.allComps}
        </SiteLink>
      </div>
    </Container>
  );
}
