import { addNegative } from "@/lib/develop/jobs";
import { MAX_NEGATIVE_BYTES } from "@/lib/develop/shot";
import { getViewer } from "@/lib/viewer";

/**
 * One negative (the JPEG as the game wrote it, as the request body; `?name=` is its file name) into an uploading
 * development. Checked again here: a JPEG with a KOKET negative's shot info, at most 8 MB.
 */
export async function POST(req: Request, ctx: RouteContext<"/api/koket/jobs/[token]/negatives">) {
  const viewer = await getViewer();
  if (!viewer?.inGuild) return Response.json({ error: "forbidden" }, { status: 403 });
  const length = Number(req.headers.get("content-length") ?? 0);
  if (length > MAX_NEGATIVE_BYTES) return Response.json({ error: "tooBig" }, { status: 413 });
  const bytes = new Uint8Array(await req.arrayBuffer());
  const name = new URL(req.url).searchParams.get("name") ?? "";
  const result = await addNegative((await ctx.params).token, viewer.discordId, name, bytes);
  const status = "ok" in result ? 200 : result.error === "notFound" ? 404 : result.error === "closed" ? 409 : 422;
  return Response.json(result, { status, headers: { "Cache-Control": "no-store" } });
}
