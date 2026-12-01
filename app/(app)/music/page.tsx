import type { Metadata } from "next";
import { MusicView } from "@/components/music/music-view";

export const metadata: Metadata = { title: "Music" };

export default function MusicPage() {
  return <MusicView />;
}
