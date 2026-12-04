import type { Metadata } from "next";
import { CompsListView } from "@/components/comps/comps-list-view";

export const metadata: Metadata = { title: "Comps" };

export default function CompsPage() {
  return <CompsListView />;
}
