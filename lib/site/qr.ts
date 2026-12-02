import { SITE_ORIGIN } from "./routing";

/*
 * What the printed QR codes point at. A table's code carries the table's public token (Admin →
 * Tables can replace it, which retires the old print); the general code is the same everywhere.
 * On the public host the proxy serves /t/… from app/site/t/[token] and /songs from app/site/songs.
 */

export const tableQrUrl = (publicToken: string): string => `${SITE_ORIGIN}/t/${publicToken}`;

export const songsQrUrl = `${SITE_ORIGIN}/songs`;

/** A token as the app makes them (and the database checks): URL-safe, 10–32 characters. */
export const isPublicToken = (s: string): boolean => /^[A-Za-z0-9_-]{10,32}$/.test(s);
