import path from "node:path";
import { DEVELOP_DIR, getGallery } from "@/lib/develop/jobs";
import { makeT } from "@/lib/i18n";
import { zipStream, type ZipEntry } from "@/lib/mods/zip";
import { getViewer } from "@/lib/viewer";

const t = makeT("ru"); // a refusal opens as a page of plain text

/** «Скачать всё»: every developed print of the gallery as one zip (stored, the JPEGs are compressed already). */
export async function GET(_req: Request, ctx: RouteContext<"/koket/[token]/zip">) {
  const viewer = await getViewer();
  const { token } = await ctx.params;
  const gallery = viewer?.inGuild ? await getGallery(token, viewer.discordId) : null;
  if (!gallery) return new Response(t("koket.gone"), { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  const mtime = new Date(gallery.createdAt);
  const entries: ZipEntry[] = gallery.photos.map((p, i) => ({
    name: `KOKET_${String(i + 1).padStart(2, "0")}${p.stock ? `_${p.stock}` : ""}.jpg`,
    path: path.join(DEVELOP_DIR, token, "out", p.file),
    size: p.size,
    crc: p.crc,
    mtime,
  }));
  const day = gallery.createdAt.slice(0, 10);
  const { length, body } = zipStream(entries);
  return new Response(body, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(length),
      "Content-Disposition": `attachment; filename="KOKET_${day}.zip"`,
      "Cache-Control": "no-store",
    },
  });
}
