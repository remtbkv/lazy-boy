import { notFound } from "next/navigation";
import { ADMIN_SHOWN, decisionsFor } from "@/lib/admin-requests";
import { listRequests } from "@/lib/app-db";
import { requirePageUser } from "@/lib/require-user";
import { allowlistMode } from "@/lib/signup-mode";
import { RequestRow } from "./request-row";

export const dynamic = "force-dynamic";

// Join requests waiting on Rem (lane 71796, lane 71780's section 7, A1). The ntfy push "Lazy Boy:
// N requests to join" opens this page. Each request shows its name and Spotify e-mail with copy
// buttons for Spotify's User Management form, and Approve (robot mode), Added and Decline.
//
// The admin's page: it reads every waiting request's name and e-mail, so anyone else gets a 404
// before any read, as /usage does. Gated HERE, not by the (app) layout (docs/SECURITY.md).
const DASHBOARD = "https://developer.spotify.com/dashboard";

const STATE_LINE: Record<string, string> = {
  pending: "Waiting for you",
  rem_ok: "Approved, the Zenbook is adding them",
  allowlist_blocked: "The Zenbook couldn't add them: add them by hand, then tap Added",
  allowlisted: "On Spotify's list, finishing",
  approved: "In, not signed in yet. Their page shows Connect; for another device, send them a link",
};

export default async function AdminRequestsPage() {
  const user = await requirePageUser();
  if (!user.admin) notFound();
  const mode = allowlistMode();
  const rows = (await Promise.all(ADMIN_SHOWN.map((s) => listRequests(s)))).flat();
  const dashboard = process.env.SPOTIFY_DASHBOARD_URL || DASHBOARD;
  return (
    <main className="mx-auto w-full max-w-lg space-y-6 p-6 text-sm">
      <h1 className="text-2xl font-semibold tracking-tight">Requests to join</h1>
      <p className="text-muted-foreground">
        {mode === "robot"
          ? "Approve sends them to the Zenbook, which adds them in Spotify's User Management. If you add someone there yourself, tap Added."
          : "Add the name and e-mail in Spotify's User Management, then tap Added."}{" "}
        <a href={dashboard} target="_blank" rel="noreferrer" className="underline">
          Open User Management
        </a>
      </p>
      {rows.length === 0 ? (
        <p>No one is waiting.</p>
      ) : (
        <ul className="space-y-4">
          {rows.map((r) => (
            <RequestRow
              key={r.id}
              id={r.id}
              name={r.name}
              email={r.email}
              stateLine={STATE_LINE[r.state] ?? r.state}
              decisions={decisionsFor(r.state, mode)}
              linkable={r.state === "approved"}
            />
          ))}
        </ul>
      )}
    </main>
  );
}
