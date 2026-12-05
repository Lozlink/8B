"use client";

import { useEffect, useRef, useState } from "react";
import type { Side } from "@/lib/comps/types";
import type { PublicCompMatchDTO, PublicCompSideDTO } from "@/lib/domain/types";
import { currentRoundIndex, gridPlacement, sideText, type BracketSection } from "@/lib/site/comps";
import { compCopy } from "@/lib/site/content";
import { LiveDot } from "./live-dot";

const c = compCopy;

/** Below Tailwind's `md`: rounds are swiped one at a time rather than lined up side by side. */
const PHONE = "(max-width: 47.99rem)";

/** In-page anchors for the parts of a double-elimination draw. */
export const sectionAnchor = { W: "winners", L: "losers", GF: "final" } as const;

function SideRow({ side, me, match }: { side: PublicCompSideDTO; me: Side; match: PublicCompMatchDTO }) {
  const { text, known } = sideText(side);
  const won = match.winner === me;
  const lost = match.winner !== null && !won;
  const tone = won ? "font-bold text-chalk" : lost || !known ? "text-muted" : "text-chalk";
  return (
    <p className="flex items-baseline justify-between gap-3 py-1.5">
      <span className={`min-w-0 break-words text-lg leading-snug ${tone}`}>
        {text}
        {won ? <span className="sr-only"> ({c.wonSpoken})</span> : null}
      </span>
      {side.frames !== null ? (
        <span className={`shrink-0 text-lg tabular-nums ${won ? "font-bold text-chalk" : "text-muted"}`}>{side.frames}</span>
      ) : won && match.walkover ? (
        <span className="shrink-0 text-sm font-bold uppercase tracking-wide text-chalk">
          <span aria-hidden="true">{c.walkover}</span>
          <span className="sr-only">{c.walkoverSpoken}</span>
        </span>
      ) : null}
    </p>
  );
}

function MatchCard({ match }: { match: PublicCompMatchDTO }) {
  const onTable = match.status === "on_table" && match.tableName !== null;
  return (
    <div className={`rounded-xl border-2 px-4 py-3 ${onTable ? "border-brand bg-surface-2" : "border-line bg-surface"}`}>
      <p className="flex min-h-5 items-center justify-between gap-3 text-xs font-semibold uppercase tracking-[0.14em] text-muted">
        <span>{match.code}</span>
        {onTable ? (
          <span className="flex items-center gap-1.5 text-chalk">
            <LiveDot />
            {c.onTable(match.tableName ?? "")}
          </span>
        ) : null}
      </p>
      <div className="mt-1.5 divide-y divide-line">
        <SideRow side={match.a} me="a" match={match} />
        <SideRow side={match.b} me="b" match={match} />
      </div>
    </div>
  );
}

/**
 * One part of the draw (the whole of it in single elimination): a column per round, side by side.
 * On a phone the columns are swiped through, one at a time; from tablet width each match also lines
 * up between the two that feed it.
 */
export function BracketPart({ section, title, headingId }: { section: BracketSection; title: string; headingId: string }) {
  const strip = useRef<HTMLDivElement>(null);
  // Decided once, when this part first shows: later refreshes never move what someone is looking at.
  const [startRound] = useState(() => currentRoundIndex(section.rounds));

  useEffect(() => {
    const el = strip.current;
    if (!el || startRound === 0) return;
    const column = el.querySelector<HTMLElement>(`[data-round="${startRound}"]`);
    if (column) el.scrollLeft = column.offsetLeft - parseFloat(getComputedStyle(el).paddingLeft);
  }, [startRound]);

  // On a phone the strip would be as tall as its longest round, leaving a gap under a short later
  // one. Once a swipe settles, it takes the height of the rounds in view instead. A refresh changes
  // what's in the columns, which the ResizeObserver picks up; the effect itself only starts again if
  // a round comes or goes (the reset final), so a refresh never clears the height and re-measures
  // under someone reading further down.
  const roundCount = section.rounds.length;
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const phone = window.matchMedia(PHONE);
    let timer: number | undefined;
    const fit = () => {
      if (!phone.matches) {
        el.style.height = "";
        return;
      }
      const view = el.getBoundingClientRect();
      let tallest = 0;
      el.querySelectorAll<HTMLElement>("[data-round]").forEach((column) => {
        const r = column.getBoundingClientRect();
        if (Math.min(r.right, view.right) - Math.max(r.left, view.left) > 40) tallest = Math.max(tallest, column.offsetHeight);
      });
      if (tallest === 0) return;
      // Only ever the strip's own height. The page is never scrolled from here: this also runs on
      // every 20-second refresh, when someone may be reading a part of the draw further down.
      const height = `${tallest + parseFloat(getComputedStyle(el).paddingBottom)}px`;
      if (el.style.height !== height) el.style.height = height;
    };
    const settle = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(fit, 120);
    };
    fit();
    el.addEventListener("scroll", settle, { passive: true });
    phone.addEventListener("change", fit);
    const resize = new ResizeObserver(settle);
    el.querySelectorAll("[data-round]").forEach((column) => resize.observe(column));
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener("scroll", settle);
      phone.removeEventListener("change", fit);
      resize.disconnect();
      el.style.height = "";
    };
  }, [roundCount]);

  return (
    <section id={sectionAnchor[section.bracket]} aria-labelledby={headingId} className="mt-14 scroll-mt-6">
      <h2 id={headingId} className="display text-[clamp(2.25rem,7vw,3.5rem)] text-chalk">
        {title}
      </h2>
      {/* Focusable so the columns can be scrolled from a keyboard too. */}
      <div
        ref={strip}
        role="region"
        aria-labelledby={headingId}
        tabIndex={0}
        // The gap matches the side padding, so the round before the one in view is fully out of sight.
        className="relative -mx-5 mt-6 flex snap-x snap-mandatory items-start gap-5 overflow-x-auto overflow-y-hidden scroll-px-5 px-5 pb-4 sm:-mx-8 sm:gap-8 sm:scroll-px-8 sm:px-8 md:items-stretch"
      >
        {section.rounds.map((round, i) => {
          const roundId = `${headingId}-r${round.round}`;
          // "Grand final" under the heading "Grand final": said once on screen, still a heading for screen readers.
          const repeatsTitle = round.name === title;
          return (
            // On a wide screen the rounds share the width (four fit beside each other); more scroll.
            <section
              key={round.round}
              aria-labelledby={roundId}
              data-round={i}
              className="flex w-[17rem] shrink-0 snap-start flex-col lg:w-auto lg:min-w-[14.5rem] lg:max-w-[19rem] lg:flex-1"
            >
              <h3 id={roundId} className={repeatsTitle ? "sr-only" : "text-lg font-bold leading-tight text-chalk"}>
                {round.name}
              </h3>
              {repeatsTitle && section.rounds.length > 1 ? (
                // Keeps this column's matches level with the next column's, which has a name line (side by side from tablet width).
                <p aria-hidden="true" className="hidden text-lg font-bold leading-tight md:block">
                  {"\u00a0"}
                </p>
              ) : null}
              <p className="mt-0.5 text-sm text-muted">{c.roundRace(round.raceTo)}</p>
              <ol
                className="mt-4 flex flex-1 flex-col gap-3 md:grid"
                style={{ gridTemplateRows: `repeat(${section.rows}, minmax(0, 1fr))` }}
              >
                {round.matches.map((m) => {
                  const at = gridPlacement(m.slot, round.slots, section.rows);
                  return (
                    <li key={m.code} className="md:self-center" style={{ gridRow: `${at.start} / span ${at.span}` }}>
                      <MatchCard match={m} />
                    </li>
                  );
                })}
              </ol>
            </section>
          );
        })}
        {/* Room after the last round on a phone, so it can snap into place like the others. */}
        <div aria-hidden="true" className="w-[calc(100%-18.25rem)] shrink-0 sm:w-[calc(100%-19rem)] md:hidden" />
      </div>
    </section>
  );
}
