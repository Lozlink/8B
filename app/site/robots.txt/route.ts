import { site } from "@/lib/site/content";

// The QR code pages are for people in the venue: a table's page (/t/…) and song requests (/songs).
// Both also say noindex themselves.
export function GET(): Response {
  const body = `User-agent: *\nAllow: /\nDisallow: /t/\nDisallow: /songs\n\nSitemap: ${site.url}/sitemap.xml\n`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
