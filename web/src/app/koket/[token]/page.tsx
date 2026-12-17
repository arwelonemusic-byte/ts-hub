import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { KoketGallery } from "@/components/koket/KoketGallery";
import { KoketHeader } from "@/components/koket/KoketHeader";
import { galleryZipNames, getGallery } from "@/lib/develop/jobs";
import { gearLabels, stockLabel } from "@/lib/develop/labels";
import { getT } from "@/lib/i18n-server";
import type { GamePhoto } from "@/lib/types";
import { getViewer } from "@/lib/viewer";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: `${t("koket.gallery.title")} · TS Hub` };
}

/** A developed film: the member's prints for 24 hours, theirs alone (anyone else gets a 404). */
export default async function KoketGalleryPage({ params }: PageProps<"/koket/[token]">) {
  const { token } = await params;
  const viewer = await getViewer();
  const gallery = viewer?.inGuild ? await getGallery(token, viewer.discordId) : null;
  if (!viewer || !gallery) notFound();
  const { t, locale } = await getT();

  const photos: GamePhoto[] = gallery.photos.map((p) => ({
    id: `${token}-${p.file}`,
    key: p.file,
    src: `/koket/${token}/files/${p.file}`,
    thumb: `/koket/${token}/files/${p.thumb}`,
    width: p.width,
    height: p.height,
    takenAt: p.taken || gallery.createdAt,
    photographer: viewer.name,
    film: [`KOKET ${stockLabel(t, p.stock, p.look)}`, ...gearLabels(t, p)].join(" · "),
    frame: p.exposure || undefined,
    roll: p.roll || undefined,
  }));

  return (
    <main className="flex flex-col items-center px-4 pb-24 pt-10 md:px-8">
      <div className="flex w-full max-w-[1056px] flex-col gap-10">
        <KoketHeader name={viewer.name} />
        <KoketGallery
          token={token}
          photos={photos}
          createdAt={gallery.createdAt}
          zipNames={galleryZipNames(gallery)}
          expiresAt={gallery.expiresAt}
          refused={gallery.refused.map((r) => r.name)}
          locale={locale}
        />
      </div>
    </main>
  );
}
