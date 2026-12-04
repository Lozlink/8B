import { SiteLink } from "./site-link";
import type { FaqItem } from "@/lib/site/content";

/** One question in the FAQ, opening to its answer. */
export function FaqEntry({ item, open = false }: { item: FaqItem; open?: boolean }) {
  return (
    <details open={open} className="border-b border-line">
      <summary className="flex min-h-16 items-center justify-between gap-6 py-4 text-xl font-semibold text-chalk">
        {item.question}
        <span aria-hidden="true" className="faq-mark text-3xl font-normal leading-none text-brand transition-[rotate] duration-150">
          +
        </span>
      </summary>
      <p className="max-w-xl pb-6 text-lg leading-relaxed text-muted">
        {item.answer}
        {item.link ? (
          <>
            {" "}
            <SiteLink
              href={item.link.href}
              className="rounded-sm text-chalk underline decoration-chalk/30 decoration-2 underline-offset-[5px] hover:decoration-brand"
            >
              {item.link.label}
            </SiteLink>
          </>
        ) : null}
      </p>
    </details>
  );
}
