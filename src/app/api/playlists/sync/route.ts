import { after } from "next/server";
import { startLibrarySync } from "@/lib/playlists-sync";
import { requireRouteTabUser } from "@/lib/tab-user";
import { taskDone } from "@/lib/tasks/registry";

// Triggered by the client when the stored library is empty or stale. Kicks the full library scan as a background task
// and returns its id immediately, or the reason it skipped (rate-limited, fresh, frozen) — the scan runs off the request,
// paced and committing per playlist; the client watches progress only on a cold start (components/playlists-sync.tsx).
export async function POST(req: Request) {
  const user = await requireRouteTabUser(req);
  if (user instanceof Response) return user;
  try {
    const r = await startLibrarySync(user);
    if (r.skipped !== undefined || r.taskId === undefined) {
      return Response.json({ ok: true, skipped: r.skipped ?? "unknown" });
    }
    // Keep the invocation alive until the detached scan finishes — without this, Vercel may
    // freeze the function the moment the response returns, mid-scan (audit 2026-08-19, T2.10).
    // A callback, not the promise, so the scan's own after() writes (api_log, the ledger) join
    // the queue it holds open and land too (lane 71726).
    const id = r.taskId;
    after(() => taskDone(id));
    return Response.json({ ok: true, taskId: r.taskId });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return Response.json({ ok: false, error: msg }, { status: msg === "unauthorized" ? 401 : 500 });
  }
}
