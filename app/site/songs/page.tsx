import type { Metadata } from "next";
import { SongsPage } from "@/components/site/songs/songs-page";

// Only for people in the venue: kept out of search, with no canonical or share card of its own.
export const metadata: Metadata = {
  title: { absolute: "Put a song on | 8 Ball Lounge" },
  alternates: { canonical: null },
  robots: { index: false, follow: false },
  openGraph: null,
  twitter: null,
};

// On the public host this is /songs (the proxy serves it from /site/songs).
export default function SongsQrPage() {
  return <SongsPage />;
}
