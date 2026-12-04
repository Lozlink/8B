import { scriptJson } from "@/lib/site/comps";

/** Search-engine data (JSON-LD). Build `data` from lib/site/comps.ts so it only says what the page does. */
export function StructuredData({ data }: { data: unknown }) {
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: scriptJson(data) }} />;
}
