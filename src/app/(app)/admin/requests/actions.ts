"use server";

// /admin/requests' one action (lane 71796, A1): Rem's Approve, Added or Decline on one join
// request. The admin's only: requireTabUser first, then the admin flag, before any read.
import { revalidatePath } from "next/cache";
import { decideRequest, isAdminDecision, mintJoinLink } from "@/lib/admin-requests";
import { admin } from "@/lib/copy/admin";
import { requireTabUser } from "@/lib/tab-user";

const ID_RE = /^[a-z2-7]{12}$/;

export type DecideResult = { ok: true; state: string } | { ok: false; error: string; retry?: true };

export async function decideRequestAction(pageUid: string, id: unknown, decision: unknown): Promise<DecideResult> {
  const gate = await requireTabUser(pageUid);
  if ("ok" in gate) return gate;
  if (!gate.admin) return { ok: false, error: admin("AD12") };
  if (typeof id !== "string" || !ID_RE.test(id) || !isAdminDecision(decision)) return { ok: false, error: admin("AD13") };
  try {
    const m = await decideRequest(id, decision, Date.now());
    revalidatePath("/admin/requests");
    if (m.kind === "moved" || m.kind === "repeat") return { ok: true, state: m.state };
    if (m.kind === "missing") return { ok: false, error: admin("AD14") };
    if (m.kind === "full") return { ok: false, error: admin("AD15") };
    return { ok: false, error: admin("AD16", { state: m.state }) };
  } catch (e) {
    console.error(`[admin] ${decision} on ${id} failed: ${String(e)}`);
    return { ok: false, error: admin("AD17"), retry: true };
  }
}

// A6: a join link for an approved request, for the friend's other device. The path only; the page
// puts its own origin in front.
export async function joinLinkAction(pageUid: string, id: unknown): Promise<{ ok: true; path: string } | { ok: false; error: string; retry?: true }> {
  const gate = await requireTabUser(pageUid);
  if ("ok" in gate) return gate;
  if (!gate.admin) return { ok: false, error: admin("AD12") };
  if (typeof id !== "string" || !ID_RE.test(id)) return { ok: false, error: admin("AD13") };
  try {
    const path = await mintJoinLink(id, Date.now());
    return path ? { ok: true, path } : { ok: false, error: admin("AD18") };
  } catch (e) {
    console.error(`[admin] link for ${id} failed: ${String(e)}`);
    return { ok: false, error: admin("AD17"), retry: true };
  }
}
