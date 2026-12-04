import { Suspense } from "react";
import { Container } from "./container";
import { FaqEntry } from "./faq-entry";
import { LoyaltyFaqEntry } from "./loyalty-faq";
import { faqItems, site } from "@/lib/site/content";

export function Faq() {
  return (
    <section id="faq" aria-labelledby="faq-heading" className="scroll-mt-20 bg-surface">
      <Container className="grid gap-10 py-20 sm:py-24 lg:grid-cols-[1fr_1.7fr] lg:gap-16">
        <h2 id="faq-heading" className="display text-[clamp(2.5rem,7vw,4.25rem)] text-chalk">
          {site.faqHeading}
        </h2>
        <div>
          {faqItems.map((f, i) => (
            <FaqEntry key={f.question} item={f} open={i === 0} />
          ))}
          {/* The one answer that depends on settings: read per request, last so nothing shifts under it. */}
          <Suspense fallback={null}>
            <LoyaltyFaqEntry />
          </Suspense>
        </div>
      </Container>
    </section>
  );
}
