import { startJob } from "@/lib/develop/jobs";
import { getViewer } from "@/lib/viewer";

/** Every negative is uploaded: the development joins the queue. */
export async function POST(_req: Request, ctx: RouteContext<"/api/koket/jobs/[token]/start">) {
  const viewer = await getViewer();
  if (!viewer?.inGuild) return Response.json({ error: "forbidden" }, { status: 403 });
  const result = await startJob((await ctx.params).token, viewer.discordId);
  // A status has an `error` field too (null), so tell them apart by `phase`.
  const status = "phase" in result ? 200 : result.error === "notFound" ? 404 : 409;
  return Response.json(result, { status, headers: { "Cache-Control": "no-store" } });
}
