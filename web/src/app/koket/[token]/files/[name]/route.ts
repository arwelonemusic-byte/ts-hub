import { readFile } from "node:fs/promises";
import { galleryFile } from "@/lib/develop/jobs";
import { getViewer } from "@/lib/viewer";

/**
 * A developed print (NN.jpg) or its grid copy (NN_t.jpg), for the gallery's member only. Not under /uploads: Caddy
 * serves that folder to anyone and caches it for good, and these are personal and gone after 24 hours.
 */
export async function GET(_req: Request, ctx: RouteContext<"/koket/[token]/files/[name]">) {
  const viewer = await getViewer();
  const { token, name } = await ctx.params;
  const file = viewer?.inGuild ? await galleryFile(token, viewer.discordId, name) : null;
  const bytes = file ? await readFile(file).catch(() => null) : null;
  if (!bytes) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  return new Response(new Uint8Array(bytes), {
    headers: { "Content-Type": "image/jpeg", "Content-Length": String(bytes.length), "Cache-Control": "private, max-age=86400" },
  });
}
