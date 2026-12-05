import "server-only";
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { z } from "zod";
import { signToken, verifyToken } from "./auth";

/*
 * A phone's id for the QR pages, so song requests and searches are counted per phone and not per
 * address (everyone on the venue Wi-Fi shares one). It is a random id in a cookie. The cookie is
 * signed so a phone can't make up ids to dodge its limit. It can still throw the cookie away and
 * get a new id; that is what the higher per-address ceiling is for (lib/server/song-requests.ts).
 * The id is never stored as it is: only a keyed hash of it (`customerPhone`).
 */

const COOKIE = "8bl_phone";
const AUDIENCE = "phone";
const TTL_SECONDS = 30 * 24 * 60 * 60;

/** This phone's id. A phone without a valid cookie is given a new one, set on this response. */
export async function phoneId(): Promise<string> {
  const jar = await cookies();
  const payload = await verifyToken(jar.get(COOKIE)?.value, AUDIENCE);
  if (payload && z.uuid().safeParse(payload.sub).success) return payload.sub as string;

  const id = randomUUID();
  jar.set(COOKIE, await signToken({ sub: id }, TTL_SECONDS, AUDIENCE), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    // Only the QR pages' API needs it; the staff app never sees it.
    path: "/api/public",
    maxAge: TTL_SECONDS,
  });
  return id;
}
