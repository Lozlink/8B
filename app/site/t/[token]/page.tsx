import type { Metadata } from "next";
import { Suspense } from "react";
import { TablePage, TablePageFallback } from "@/components/site/songs/table-page";

// Only for people in the venue: kept out of search, with no canonical or share card of its own.
export const metadata: Metadata = {
  title: { absolute: "Your table | 8 Ball Lounge" },
  alternates: { canonical: null },
  robots: { index: false, follow: false },
  openGraph: null,
  twitter: null,
};

async function Table({ params }: { params: PageProps<"/site/t/[token]">["params"] }) {
  const { token } = await params;
  return <TablePage token={token} />;
}

// On the public host this is /t/<token> (the proxy serves it from /site/t/<token>).
export default function TableQrPage({ params }: PageProps<"/site/t/[token]">) {
  return (
    <Suspense fallback={<TablePageFallback />}>
      <Table params={params} />
    </Suspense>
  );
}
