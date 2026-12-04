import type { Metadata } from "next";
import { Suspense } from "react";
import { CompView } from "@/components/comps/comp-view";
import { Spinner } from "@/components/ui";

export const metadata: Metadata = { title: "Comp" };

type Params = Promise<{ id: string }>;

async function Comp({ params }: { params: Params }) {
  const { id } = await params;
  return <CompView id={id} />;
}

export default function CompPage({ params }: { params: Params }) {
  return (
    <Suspense fallback={<Spinner />}>
      <Comp params={params} />
    </Suspense>
  );
}
