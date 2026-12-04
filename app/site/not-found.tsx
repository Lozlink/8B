import Link from "next/link";
import { Container } from "@/components/site/container";

// Rendered inside app/site/layout.tsx, which already supplies <main> and the footer.
export default function SiteNotFound() {
  return (
    <Container className="py-28 sm:py-40">
      <p className="text-sm font-semibold uppercase tracking-[0.18em] text-brand">404</p>
      <h1 className="mt-4 text-4xl font-black tracking-tight sm:text-6xl">That page is not here</h1>
      <p className="mt-5 max-w-md text-lg text-muted">The link may be old or mistyped.</p>
      <Link
        href="/"
        className="mt-9 inline-flex min-h-12 items-center rounded-lg bg-brand px-6 text-base font-bold text-on-brand transition-colors hover:bg-brand-dark"
      >
        Go to the home page
      </Link>
    </Container>
  );
}
