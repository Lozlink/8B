import type { Metadata } from "next";
import { unstable_rethrow } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { Container } from "@/components/site/container";
import { CompsList, CompsListFallback } from "@/components/site/comps/comps-list";
import { StructuredData } from "@/components/site/comps/structured-data";
import type { PublicCompsDTO } from "@/lib/domain/types";
import { listPublicComps } from "@/lib/server/comps-public";
import { compsJsonLd } from "@/lib/site/comps";
import { compCopy, site } from "@/lib/site/content";

const { title, description } = site.comps.meta;
// The home page's share card (app/site/opengraph-image.tsx). Setting openGraph here replaces the
// one inherited from the site layout, so the image has to be named again.
const image = { url: "/site/opengraph-image", width: 1200, height: 630, alt: site.meta.ogAlt };

// On the public host this is /comps (the proxy serves it from /site/comps).
export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: "/comps" },
  openGraph: {
    type: "website",
    url: "/comps",
    siteName: site.name,
    locale: "en_AU",
    title,
    description,
    images: [image],
  },
  twitter: { card: "summary_large_image", title, description, images: [image] },
};

/** Read when the page is requested: comps are added, drawn and finished through the day. */
async function Comps() {
  await connection();
  let data: PublicCompsDTO;
  try {
    data = await listPublicComps();
  } catch (e) {
    unstable_rethrow(e);
    console.error("[site] couldn't list comps", e instanceof Error ? e.message : e);
    return <p className="mt-12 text-xl text-muted">{compCopy.loadFailed}</p>;
  }
  const now = new Date().toISOString();
  return (
    <>
      <CompsList data={data} now={now} />
      {data.upcoming.length > 0 ? <StructuredData data={compsJsonLd(data.upcoming, now)} /> : null}
    </>
  );
}

export default function CompsPage() {
  return (
    <section aria-labelledby="comps-heading">
      <Container className="pb-20 pt-8 sm:pb-28 sm:pt-14">
        <h1 id="comps-heading" className="display text-[clamp(3rem,11vw,7rem)] text-chalk">
          {site.comps.heading}
        </h1>
        <div className="chalk-rule mt-7" />
        <p className="mt-7 max-w-md text-xl leading-relaxed text-muted sm:text-2xl sm:leading-relaxed">{site.comps.lead}</p>
        <Suspense fallback={<CompsListFallback />}>
          <Comps />
        </Suspense>
      </Container>
    </section>
  );
}
