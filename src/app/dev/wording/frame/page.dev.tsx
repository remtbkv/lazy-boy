import { notFound } from "next/navigation";
import * as adminActions from "@/app/(app)/admin/requests/actions";
import * as actions from "@/app/(app)/actions";
import * as friendActions from "@/app/(app)/friends/actions";
import * as historyActions from "@/app/(app)/history-actions";
import { Frame } from "./frame";

// One view of the wording editor, in a frame of its own so the page's breakpoints, fixed sheets and
// menus are the real ones at either width. It gates nothing and reads nothing: the scene answers
// every request itself (setup.ts). The server actions are imported for their ids alone, so the
// scene knows which action a request is for; none is called.
export const dynamic = "force-dynamic";

export default async function FramePage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  if (process.env.NODE_ENV === "production") notFound();
  const { view = "" } = await searchParams;
  const ids: Record<string, string> = {};
  for (const [name, f] of Object.entries({ ...actions, ...adminActions, ...friendActions, ...historyActions })) {
    const id = (f as unknown as { $$id?: string }).$$id;
    if (id) ids[id] = name;
  }
  return <Frame view={view} actionIds={ids} />;
}
