import path from "node:path";
import { DEVELOP_DIR, galleryZipNames, getGallery } from "@/lib/develop/jobs";
import { makeT } from "@/lib/i18n";
import { zipStream, type ZipEntry } from "@/lib/mods/zip";
import { getViewer } from "@/lib/viewer";

const t = makeT("ru"); // a refusal opens as a page of plain text

/**
 * Every developed print of the gallery as one zip, bare (stored, the JPEGs are compressed already). «Скачать всё»
 * builds the zip of framed prints in the browser (KoketGallery) and only falls back to this link when it can't.
 */
export async function GET(_req: Request, ctx: RouteContext<"/koket/[token]/zip">) {
  const viewer = await getViewer();
  const { token } = await ctx.params;
  const gallery = viewer?.inGuild ? await getGallery(token, viewer.discordId) : null;
  if (!gallery) return new Response(t("koket.gone"), { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  const mtime = new Date(gallery.createdAt);
  const names = galleryZipNames(gallery);
  const entries: ZipEntry[] = gallery.photos.map((p, i) => ({
    name: names.prints[i],
    path: path.join(DEVELOP_DIR, token, "out", p.file),
    size: p.size,
    crc: p.crc,
    mtime,
  }));
  const { length, body } = zipStream(entries);
  return new Response(body, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(length),
      "Content-Disposition": `attachment; filename="${names.archive}"`,
      "Cache-Control": "no-store",
    },
  });
}
