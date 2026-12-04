import { Container } from "@/components/site/container";
import { SiteLink } from "@/components/site/site-link";
import { compCopy } from "@/lib/site/content";

/** An unknown, unlisted or cancelled comp. Inside the site's layout, so no header or footer of its own. */
export default function CompNotFound() {
  return (
    <Container className="py-28 sm:py-40">
      <p className="text-sm font-semibold uppercase tracking-[0.18em] text-brand">404</p>
      <h1 className="mt-4 text-4xl font-black tracking-tight sm:text-6xl">{compCopy.notFoundHeading}</h1>
      <p className="mt-5 max-w-md text-lg text-muted">{compCopy.notFoundLead}</p>
      <SiteLink
        href="/comps"
        className="mt-9 inline-flex min-h-12 items-center rounded-lg bg-brand px-6 text-base font-bold text-on-brand transition-colors hover:bg-brand-dark"
      >
        {compCopy.allComps}
      </SiteLink>
    </Container>
  );
}
