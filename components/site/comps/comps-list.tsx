import type { PublicCompSummaryDTO, PublicCompsDTO } from "@/lib/domain/types";
import { compDay, compPath, compWhen, entryLabel, formatLabel } from "@/lib/site/comps";
import { compCopy } from "@/lib/site/content";
import { SiteLink } from "../site-link";
import { LiveDot } from "./live-dot";

const c = compCopy;

const sectionHeading = "display text-[clamp(2.25rem,7vw,3.5rem)] text-chalk";
const button =
  "inline-flex min-h-12 items-center rounded-lg bg-brand px-6 text-base font-bold text-on-brand transition-colors hover:bg-brand-dark";

function Upcoming({ comp, now }: { comp: PublicCompSummaryDTO; now: string }) {
  const running = comp.status === "running";
  return (
    <li className="flex flex-col rounded-3xl bg-surface px-6 py-7 sm:px-7">
      {running ? (
        <p className="mb-3 flex items-center gap-2.5 text-sm font-bold uppercase tracking-[0.16em] text-chalk">
          <LiveDot />
          {c.onNow}
        </p>
      ) : null}
      <h3 className="display text-[clamp(2rem,7vw,2.75rem)] text-chalk">
        <SiteLink href={compPath(comp.id)} className="rounded-sm break-words hover:text-brand">
          {comp.name}
        </SiteLink>
      </h3>
      <ul className="mt-4 space-y-1 text-lg">
        <li className="text-xl font-semibold text-accent">
          <time dateTime={comp.startsAt}>{compWhen(comp.startsAt, now)}</time>
        </li>
        <li className="text-muted">{formatLabel(comp.format)}</li>
        <li className="text-muted">{entryLabel(comp.entryFeeCents)}</li>
        {comp.playerCount > 0 ? <li className="text-muted">{c.playersIn(comp.playerCount)}</li> : null}
      </ul>
      {running ? (
        <div className="mt-auto pt-6">
          <SiteLink href={compPath(comp.id)} className={button}>
            {c.seeDraw}
          </SiteLink>
        </div>
      ) : null}
    </li>
  );
}

function Result({ comp, now }: { comp: PublicCompSummaryDTO; now: string }) {
  return (
    <li className="grid gap-x-8 gap-y-2 py-5 sm:grid-cols-[1fr_auto] sm:items-baseline">
      <div>
        <SiteLink
          href={compPath(comp.id)}
          className="rounded-sm break-words text-xl font-semibold text-chalk underline decoration-chalk/30 decoration-2 underline-offset-[5px] hover:decoration-brand"
        >
          {comp.name}
        </SiteLink>
        <p className="mt-1 text-base text-muted">
          <time dateTime={comp.startsAt}>{compDay(comp.startsAt, { short: true, now })}</time>
        </p>
      </div>
      {comp.winnerName ? (
        <p className="flex items-baseline gap-3">
          <span className="text-sm font-semibold uppercase tracking-[0.16em] text-muted">{c.winner}</span>
          <span className="break-words text-xl font-bold text-chalk">{comp.winnerName}</span>
        </p>
      ) : null}
    </li>
  );
}

/** What's coming up, then the latest results. `now` (ISO) only decides whether a date needs its year. */
export function CompsList({ data, now }: { data: PublicCompsDTO; now: string }) {
  if (data.upcoming.length === 0 && data.results.length === 0) {
    return <p className="mt-12 text-xl text-muted">{c.none}</p>;
  }
  return (
    <>
      <section aria-labelledby="upcoming-heading" className="mt-16 sm:mt-20">
        <h2 id="upcoming-heading" className={sectionHeading}>
          {c.upcomingHeading}
        </h2>
        {data.upcoming.length > 0 ? (
          <ul className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {data.upcoming.map((comp) => (
              <Upcoming key={comp.id} comp={comp} now={now} />
            ))}
          </ul>
        ) : (
          <p className="mt-6 text-xl text-muted">{c.none}</p>
        )}
      </section>

      {data.results.length > 0 ? (
        <section aria-labelledby="results-heading" className="mt-16 sm:mt-20">
          <h2 id="results-heading" className={sectionHeading}>
            {c.resultsHeading}
          </h2>
          <ul className="mt-6 max-w-3xl divide-y divide-line border-y border-line">
            {data.results.map((comp) => (
              <Result key={comp.id} comp={comp} now={now} />
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

/** Stands in while the list is read. */
export function CompsListFallback() {
  return (
    <p role="status" className="mt-12 text-lg font-semibold text-chalk/80 motion-safe:animate-pulse">
      {c.loading}…
    </p>
  );
}
