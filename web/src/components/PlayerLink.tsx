import Link from "next/link";
import type { ReactNode } from "react";
import { getHubData } from "@/lib/data";

/**
 * A player's name, linked to their profile when they have one: a member matched to an in-game name who has played an
 * operation. Otherwise it's plain text, so no name leads to a 404. Say who they are by whichever is known: their
 * players.id, their Discord id, or `inGame`, the name being the one from a game's recording. A server component.
 */
export async function PlayerLink({
  name,
  memberId,
  discordId,
  inGame = false,
  className = "",
  children,
}: {
  name: string;
  memberId?: string | null;
  discordId?: string | null;
  inGame?: boolean;
  className?: string;
  /** What to show in place of the name (a chip with it). */
  children?: ReactNode;
}) {
  const profiles = await getHubData().getProfiles();
  const id =
    (memberId && profiles.members.has(memberId) && memberId) ||
    (discordId && profiles.byDiscord.get(discordId)) ||
    (inGame && profiles.byInGame.get(name)) ||
    null;
  if (!id) return <span className={className}>{children ?? name}</span>;
  return (
    // Pages have dozens of these: no prefetching.
    <Link href={`/players/${id}`} prefetch={false} className={`${className} underline-offset-2 hover:underline`}>
      {children ?? name}
    </Link>
  );
}

/** A mission's authors, comma-separated, each linked to their profile. */
export function AuthorLinks({ authors, className }: { authors: { name: string; discordId: string | null }[]; className?: string }) {
  return (
    <span>
      {authors.map((a, i) => (
        <span key={i}>
          {i > 0 && ", "}
          <PlayerLink name={a.name} discordId={a.discordId} className={className} />
        </span>
      ))}
    </span>
  );
}
