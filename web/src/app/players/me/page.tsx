import { redirect } from "next/navigation";
import { playerIdOf } from "@/lib/players";
import { getViewer } from "@/lib/viewer";

/** The viewer's own profile: the header's name links here, so it needn't know their players row. */
export default async function MyProfilePage() {
  const viewer = await getViewer();
  if (!viewer) redirect("/api/auth/login");
  const id = await playerIdOf(viewer);
  redirect(id ? `/players/${id}` : "/players");
}
