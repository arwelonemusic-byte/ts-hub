import { createJob, memberJobs } from "@/lib/develop/jobs";
import { getViewer } from "@/lib/viewer";

const noStore = { "Cache-Control": "no-store" };

/** «Проявка плёнки»: the member's developments still kept (newest first). Members of the Discord only. */
export async function GET() {
  const viewer = await getViewer();
  if (!viewer?.inGuild) return Response.json({ error: "forbidden" }, { status: 403 });
  return Response.json({ jobs: await memberJobs(viewer.discordId) }, { headers: noStore });
}

/** Opens a development for the member's negatives, uploaded one by one next (one active development per member). */
export async function POST() {
  const viewer = await getViewer();
  if (!viewer?.inGuild) return Response.json({ error: "forbidden" }, { status: 403 });
  const result = await createJob(viewer.discordId);
  return Response.json(result, { status: "error" in result ? 409 : 200, headers: noStore });
}
