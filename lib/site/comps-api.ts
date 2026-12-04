/**
 * Typed client for the public comp page's refresh (no sign-in): GET /api/public/comps/[id], which
 * answers what `getPublicComp` does (lib/server/comps-public.ts).
 *
 * Errors: a non-2xx answer has the body { error: { code, message } }. Notable codes:
 *   404 not_found — the comp is unknown, no longer listed, or cancelled
 */
import type { PublicCompDTO } from "@/lib/domain/types";

export class CompsApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "CompsApiError";
    this.status = status;
    this.code = code;
  }
}

function errorBody(json: unknown): { code: string; message: string } | null {
  if (!json || typeof json !== "object" || !("error" in json)) return null;
  const e: unknown = json.error;
  if (!e || typeof e !== "object" || !("code" in e) || !("message" in e)) return null;
  return { code: String(e.code), message: String(e.message) };
}

async function get<T>(path: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  let res: Response;
  let text: string;
  try {
    res = await fetch(path, { cache: "no-store", credentials: "omit", signal: controller.signal });
    text = await res.text();
  } catch {
    throw new CompsApiError(0, "network", "Couldn't connect.");
  } finally {
    clearTimeout(timer);
  }
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const e = errorBody(json);
    throw new CompsApiError(res.status, e?.code ?? "http_error", e?.message ?? "Something went wrong.");
  }
  return json as T;
}

export const compsApi = {
  /** One listed comp and its bracket. Poll every 20 s while it's running and the page is showing. */
  comp: (id: string) => get<PublicCompDTO>(`/api/public/comps/${encodeURIComponent(id)}`),
};
