import { jobStatus } from "@/lib/develop/jobs";
import { getViewer } from "@/lib/viewer";

/** A development's status, polled by the page. Its member only. */
export async function GET(_req: Request, ctx: RouteContext<"/api/koket/jobs/[token]">) {
  const viewer = await getViewer();
  if (!viewer?.inGuild) return Response.json({ error: "forbidden" }, { status: 403 });
  const status = await jobStatus((await ctx.params).token, viewer.discordId);
  if (!status) return Response.json({ error: "notFound" }, { status: 404 });
  return Response.json(status, { headers: { "Cache-Control": "no-store" } });
}
