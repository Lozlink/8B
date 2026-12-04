import { site } from "@/lib/site/content";

export function GET(): Response {
  // A comp's own page (/comps/<id>) is linked from /comps and needs no entry of its own.
  const pages = ["/", "/functions", "/comps", "/contact"];
  const urls = pages.map((p) => `  <url>\n    <loc>${site.url}${p}</loc>\n  </url>\n`).join("");
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}</urlset>\n`;
  return new Response(body, { headers: { "Content-Type": "application/xml; charset=utf-8" } });
}
