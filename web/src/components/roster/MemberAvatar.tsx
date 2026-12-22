"use client";

import Image from "next/image";
import { useState } from "react";

/** A member's Discord avatar in the player lists, or their initial (clan tags in [] skipped). */
export function MemberAvatar({ name, src, size = 24 }: { name: string; src: string | null; size?: 24 | 36 | 88 }) {
  const [broken, setBroken] = useState(false);
  const box = { 24: "size-6 type-caption-strong", 36: "size-9 type-caption-strong", 88: "size-22 type-heading-xl" }[size];
  // next.config allows Discord's custom avatars only; default ones, and pictures changed since the member list was
  // read (the stored link then 404s), get the initial.
  if (!broken && src?.startsWith("https://cdn.discordapp.com/avatars/")) {
    return <Image src={src} alt="" width={size} height={size} onError={() => setBroken(true)} className={`${box} shrink-0 rounded-full`} />;
  }
  return (
    <span aria-hidden className={`flex ${box} shrink-0 items-center justify-center rounded-full bg-raised text-fg-secondary`}>
      {(name.replace(/\[[^\]]*\]/g, "").match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase()}
    </span>
  );
}
