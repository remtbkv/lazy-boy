"use server";

// /admin/requests' one action (lane 71796, A1): Rem's Approve, Added or Decline on one join
// request. The admin's only: requireActionUser first, then the admin flag, before any read.
import { revalidatePath } from "next/cache";
import { decideRequest, isAdminDecision } from "@/lib/admin-requests";
import { requireActionUser } from "@/lib/require-user";

const ID_RE = /^[a-z2-7]{12}$/;

export type DecideResult = { ok: true; state: string } | { ok: false; error: string; retry?: true };

export async function decideRequestAction(id: unknown, decision: unknown): Promise<DecideResult> {
  const gate = await requireActionUser();
  if ("ok" in gate) return gate;
  if (!gate.admin) return { ok: false, error: "Not found" };
  if (typeof id !== "string" || !ID_RE.test(id) || !isAdminDecision(decision)) return { ok: false, error: "Not a request" };
  try {
    const m = await decideRequest(id, decision, Date.now());
    revalidatePath("/admin/requests");
    if (m.kind === "moved" || m.kind === "repeat") return { ok: true, state: m.state };
    if (m.kind === "missing") return { ok: false, error: "That request is gone." };
    if (m.kind === "full") return { ok: false, error: "Every place is taken." };
    return { ok: false, error: `Not from ${m.state}.` };
  } catch (e) {
    console.error(`[admin] ${decision} on ${id} failed: ${String(e)}`);
    return { ok: false, error: "That didn't go through. Try again.", retry: true };
  }
}
