import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense, cache } from "react";
import { CompLive } from "@/components/site/comps/comp-live";
import { CompFallback } from "@/components/site/comps/comp-view";
import { StructuredData } from "@/components/site/comps/structured-data";
import type { PublicCompDTO } from "@/lib/domain/types";
import { getPublicComp } from "@/lib/server/comps-public";
import { AppError } from "@/lib/server/errors";
import { compDescription, compPath, compsJsonLd, isCompId } from "@/lib/site/comps";
import { compCopy, site } from "@/lib/site/content";

type Props = { params: Promise<{ id: string }> };

// The home page's share card (app/site/opengraph-image.tsx), named again because openGraph is set here.
const image = { url: "/site/opengraph-image", width: 1200, height: 630, alt: site.meta.ogAlt };

/**
 * The comp, read once per request (the metadata and the page share it). Unknown, unlisted and
 * cancelled comps are the site's 404.
 */
const loadComp = cache(async (id: string): Promise<PublicCompDTO> => {
  await connection();
  if (!isCompId(id)) notFound();
  try {
    return await getPublicComp(id);
  } catch (e) {
    if (e instanceof AppError && e.status === 404) notFound();
    throw e;
  }
});

// Finished comps stay indexed: their results are worth finding.
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const comp = await loadComp((await params).id);
  const title = compCopy.pageTitle(comp.name);
  const description = compDescription(comp, comp.serverNow);
  const path = compPath(comp.id);
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: path },
    openGraph: { type: "website", url: path, siteName: site.name, locale: "en_AU", title, description, images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}

async function Comp({ params }: Props) {
  const comp = await loadComp((await params).id);
  return (
    <>
      <CompLive initial={comp} />
      <StructuredData data={compsJsonLd([comp], comp.serverNow)} />
    </>
  );
}

// On the public host this is /comps/<id> (the proxy serves it from /site/comps/<id>).
export default function CompPage({ params }: Props) {
  return (
    <Suspense fallback={<CompFallback />}>
      <Comp params={params} />
    </Suspense>
  );
}
