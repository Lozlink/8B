import type { PublicCompDTO } from "@/lib/domain/types";
import {
  compWhen,
  entryLabel,
  formatLabel,
  groupBracket,
  joinNames,
  matchesOnTables,
  ordinal,
  topPlacings,
} from "@/lib/site/comps";
import { compCopy } from "@/lib/site/content";
import { Container } from "../container";
import { SiteLink } from "../site-link";
import { BracketPart, sectionAnchor } from "./bracket";
import { LiveDot } from "./live-dot";

const c = compCopy;

const eyebrow = "flex items-center gap-2.5 text-sm font-bold uppercase tracking-[0.16em]";
const subHeading = "display text-[clamp(2.25rem,7vw,3.5rem)] text-chalk";

function BackLink() {
  return (
    <SiteLink
      href="/comps"
      className="inline-flex min-h-11 items-center rounded-sm text-base font-semibold text-muted underline decoration-line decoration-2 underline-offset-[5px] hover:text-chalk hover:decoration-brand"
    >
      {c.allComps}
    </SiteLink>
  );
}

function Winner({ comp }: { comp: PublicCompDTO }) {
  const { winner, rest } = topPlacings(comp.placings);
  const names = winner.length > 0 ? winner : comp.winnerName ? [comp.winnerName] : [];
  if (names.length === 0) return null;
  return (
    <section aria-labelledby="winner-heading" className="felt mt-12 p-6 sm:p-9">
      <h2 id="winner-heading" className={`${eyebrow} text-chalk/85`}>
        {c.winner}
      </h2>
      <p className="display mt-3 break-words text-[clamp(3rem,13vw,5.5rem)] text-chalk">{joinNames(names)}</p>
      {rest.length > 0 ? (
        <ol className="mt-7 space-y-2 border-t border-chalk/20 pt-5 text-lg sm:text-xl">
          {rest.map((p) => (
            <li key={p.place} className="flex gap-4">
              <span className="w-12 shrink-0 font-bold tabular-nums text-chalk">{ordinal(p.place)}</span>
              <span className="min-w-0 break-words text-chalk/90">{joinNames(p.names)}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

function Players({ comp }: { comp: PublicCompDTO }) {
  return (
    <section aria-labelledby="players-heading" className="mt-14">
      <h2 id="players-heading" className={subHeading}>
        {c.players}
      </h2>
      {comp.players.length > 0 ? (
        <>
          <p className="mt-3 text-lg text-muted">{c.playersIn(comp.players.length)}</p>
          <ol className="mt-6 grid gap-x-8 gap-y-2.5 text-xl text-chalk sm:grid-cols-2 lg:grid-cols-3">
            {comp.players.map((name, i) => (
              <li key={i} className="break-words border-b border-line pb-2.5">
                {name}
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className="mt-4 text-xl text-muted">{c.noPlayers}</p>
      )}
    </section>
  );
}

function PlayingNow({ comp }: { comp: PublicCompDTO }) {
  const playing = matchesOnTables(comp.matches);
  if (playing.length === 0) return null;
  return (
    <section aria-labelledby="playing-heading" className="mt-12">
      <h2 id="playing-heading" className={`${eyebrow} text-chalk`}>
        <LiveDot />
        {c.playingNow}
      </h2>
      <ul className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {playing.map((m) => (
          <li key={m.code} className="rounded-xl border-2 border-brand bg-surface-2 px-5 py-4">
            <p className="text-sm font-bold uppercase tracking-[0.16em] text-brand">{m.tableName}</p>
            <p className="mt-1 break-words text-xl font-semibold text-chalk">
              {m.a.name ?? m.a.from} <span className="font-normal text-muted">{c.versus}</span> {m.b.name ?? m.b.from}
            </p>
            <p className="mt-0.5 text-base text-muted">
              {m.roundName}, {m.code}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A comp's page: what it is, then the players (before the draw) or the draw, winner first once it's over. */
export function CompView({ comp }: { comp: PublicCompDTO }) {
  const sections = groupBracket(comp.matches);
  const double = comp.format === "double";
  const running = comp.status === "running";
  const finished = comp.status === "finished";

  return (
    <Container className="pb-20 pt-4 sm:pb-28 sm:pt-10">
      <BackLink />
      <header className="mt-6">
        {running ? (
          <p className={`${eyebrow} text-chalk`}>
            <LiveDot />
            {c.onNow}
          </p>
        ) : finished ? (
          <p className={`${eyebrow} text-muted`}>{c.finished}</p>
        ) : null}
        <h1 className="display mt-3 break-words text-[clamp(2.75rem,10vw,5.5rem)] text-chalk">{comp.name}</h1>
        <div className="chalk-rule mt-6" />
        <ul className="mt-6 flex flex-col gap-1 text-lg sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-7">
          <li className="text-xl font-semibold text-accent">
            <time dateTime={comp.startsAt}>{compWhen(comp.startsAt, comp.serverNow)}</time>
          </li>
          <li className="text-muted">{formatLabel(comp.format)}</li>
          <li className="text-muted">{entryLabel(comp.entryFeeCents)}</li>
          <li className="text-muted">{c.raceTo(comp.raceTo, comp.finalRaceTo)}</li>
        </ul>
      </header>

      {finished ? <Winner comp={comp} /> : null}

      {sections.length === 0 ? (
        <Players comp={comp} />
      ) : (
        <>
          {running ? <PlayingNow comp={comp} /> : null}
          {double && sections.length > 1 ? (
            <nav aria-label={c.draw} className="mt-12 flex gap-2">
              {sections.map((s) => (
                <a
                  key={s.bracket}
                  href={`#${sectionAnchor[s.bracket]}`}
                  className="inline-flex min-h-11 flex-auto items-center justify-center whitespace-nowrap rounded-full border-2 border-chalk/25 px-4 text-base font-bold text-chalk transition-colors hover:border-brand sm:flex-none sm:px-5"
                >
                  {c.jump[s.bracket]}
                </a>
              ))}
            </nav>
          ) : null}
          {sections.map((s) => (
            <BracketPart key={s.bracket} section={s} title={double ? c.sections[s.bracket] : c.draw} headingId={`draw-${s.bracket}`} />
          ))}
        </>
      )}
    </Container>
  );
}

/** Stands in while the comp is read. */
export function CompFallback() {
  return (
    <Container className="pb-20 pt-4 sm:pb-28 sm:pt-10">
      <BackLink />
      <p role="status" className="mt-10 text-lg font-semibold text-chalk/80 motion-safe:animate-pulse">
        {c.loading}…
      </p>
    </Container>
  );
}
