import { NextResponse } from "next/server";
import { discordConfigured, getOAuthURL } from "@/lib/auth/discord";
import {
  cookieOptions,
  NEXT_COOKIE,
  sanitizeReturnUrl,
  STATE_COOKIE,
} from "@/lib/auth/session";
import { siteUrl } from "@/lib/site";

export async function GET(request: Request) {
  if (!discordConfigured()) {
    return NextResponse.redirect(siteUrl("/events?auth=not_configured", request));
  }
  const nextParam = new URL(request.url).searchParams.get("next");
  const base = process.env.NEXT_PUBLIC_BASE_URL || siteUrl("/", request);
  const safeNext = sanitizeReturnUrl(nextParam, base);

  const state = crypto.randomUUID();
  const res = NextResponse.redirect(getOAuthURL(state));
  res.cookies.set(STATE_COOKIE, state, cookieOptions(10 * 60));
  if (safeNext) {
    res.cookies.set(NEXT_COOKIE, safeNext, cookieOptions(10 * 60));
  } else {
    res.cookies.delete(NEXT_COOKIE);
  }
  return res;
}
