import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";

/*
 * The Tactical Shift login, shared by TS Hub and the Training Portal (docs/shared-login.md): one HS256
 * cookie, `ts_auth`, set on the parent domain in production (AUTH_COOKIE_DOMAIN=tacticalshift.ru) and signed
 * with TS_AUTH_SECRET, the same value in both apps' env files. Log in on either site and both see you; log
 * out on either and both forget you. In dev the cookie stays on localhost. The portal's
 * src/lib/auth/session.ts has the same cookie, payload and options: change both together.
 */
export const SESSION_COOKIE_NAME = "ts_auth";
/** CSRF guard for the OAuth round-trip (this site only). */
export const STATE_COOKIE = "ts_hub_oauth_state";
/** Optional post-login return URL (ts_hub_oauth_next, same-domain / *.tacticalshift.ru only). */
export const NEXT_COOKIE = "ts_hub_oauth_next";
const SESSION_MAX_AGE = 7 * 24 * 60 * 60;

/**
 * Validates an OAuth return URL so open redirects are impossible while allowing
 * cross-subdomain redirects back to planner.tacticalshift.ru / training.tacticalshift.ru.
 */
export function sanitizeReturnUrl(
  raw: string | null | undefined,
  base: string,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    try {
      return new URL(trimmed, base).toString();
    } catch {
      return null;
    }
  }
  try {
    const u = new URL(trimmed);
    const isProdDomain =
      u.protocol === "https:" &&
      (u.hostname === "tacticalshift.ru" ||
        u.hostname.endsWith(".tacticalshift.ru"));
    const isDevLocal =
      process.env.NODE_ENV !== "production" &&
      u.protocol === "http:" &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1");
    if (isProdDomain || isDevLocal) {
      return u.toString();
    }
  } catch {
    // ignore malformed URLs
  }
  return null;
}

export interface SessionPayload {
  userId: string;
  username: string;
  /** Server nickname, else global name, else username. */
  displayName: string;
  /** Discord's avatar hash (not a URL): each app builds the image URL. */
  avatar: string | null;
  roles: string[];
}

/** A verified session plus the token's standard claims (not part of the payload we sign). */
export interface Session extends SessionPayload {
  /** When the cookie was issued (JWT `iat`, seconds), by either app; the portal re-issues it when roles change. */
  issuedAt?: number;
}

const secret = () => new TextEncoder().encode(process.env.TS_AUTH_SECRET);

export async function createSessionToken(payload: SessionPayload): Promise<string> {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(`${SESSION_MAX_AGE}s`)
    .setIssuedAt()
    .sign(secret());
}

export async function getSession(): Promise<Session | null> {
  if (!process.env.TS_AUTH_SECRET) return null;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret());
    return { ...(payload as unknown as SessionPayload), issuedAt: payload.iat };
  } catch {
    return null;
  }
}

/** Host-only cookie options (the OAuth state). */
export function cookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge,
  };
}

/** The shared login cookie: on the parent domain when AUTH_COOKIE_DOMAIN is set. */
export const sessionCookieOptions = () => ({
  ...cookieOptions(SESSION_MAX_AGE),
  ...(process.env.AUTH_COOKIE_DOMAIN ? { domain: process.env.AUTH_COOKIE_DOMAIN } : {}),
});

/** Logging out: the same name, path and domain, expired — a cookie set on the parent domain only goes this way. */
export const clearedSessionCookie = () => ({ ...sessionCookieOptions(), maxAge: 0 });
