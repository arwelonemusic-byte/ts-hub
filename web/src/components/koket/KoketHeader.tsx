import Link from "next/link";

/**
 * The /koket pages' own header (they're standalone, without the hub's AppHeader): the KOKET wordmark, a way back to
 * the hub and who is signed in.
 */
export function KoketHeader({ name }: { name: string | null }) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex items-center gap-3.5">
        {/* eslint-disable-next-line @next/next/no-img-element -- a 148×22 SVG wordmark, nothing for next/image to do */}
        <img src="/koket/koket.svg" alt="KOKET" width={148} height={22} />
        <span className="h-5 w-px bg-line-strong" aria-hidden />
        <Link href="/" className="type-label-s text-fg-secondary hover:text-fg">
          TS Hub
        </Link>
      </div>
      {name && <span className="rounded-full bg-surface px-3 py-1.5 type-label-s text-fg-body">{name}</span>}
    </header>
  );
}
