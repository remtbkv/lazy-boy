"use client";

import { useActionState, useState } from "react";
import { disconnectAction } from "@/app/(app)/actions";
import { Button } from "@/components/ui/button";
import { useUid } from "@/components/user-context";
import { clearStored, idbKV } from "@/lib/search-cache";
import { clearThisBrowser, leaveForAnotherUser, markLeaving, namesAnotherUser } from "@/lib/user-storage";
import { account } from "@/lib/copy/account";
import { rich } from "@/lib/copy/rich";
import { DISCONNECT_WORD } from "@/lib/disconnect-word";

// Step 0 of the deletion job (PLAN.md §12.3): the export, built in the browser from the two
// payloads Home already loads (every play, and the library), offered before anything is deleted.
export function ExportButton() {
  const uid = useUid();
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  async function save() {
    setState("busy");
    try {
      const [history, library] = await Promise.all(
        ["/api/search/history", "/api/search/library"].map(async (u) => {
          const r = await fetch(u, { cache: "no-store" });
          if (!r.ok) throw new Error(String(r.status));
          return r.json();
        }),
      );
      // This browser is signed in as someone else now: their history is not this page's to save.
      if (namesAnotherUser(history, uid) || namesAnotherUser(library, uid)) return leaveForAnotherUser(uid);
      const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), history, library })], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "lazy-boy-export.json";
      a.click();
      URL.revokeObjectURL(a.href);
      setState("idle");
    } catch {
      setState("failed");
    }
  }
  return (
    <div className="space-y-1">
      <Button type="button" variant="outline" onClick={save} disabled={state === "busy"}>
        {state === "busy" ? account("AC14") : account("AC13")}
      </Button>
      {state === "failed" && <p className="text-xs text-destructive">{account("AC15")}</p>}
    </div>
  );
}

export function DisconnectForm() {
  const uid = useUid();
  const [state, run, pending] = useActionState(
    async (_prev: { error?: string } | null, data: FormData) => {
      const r = await disconnectAction(data);
      if (!r?.stale) return r ?? null;
      leaveForAnotherUser(uid); // B is signed in here now: nothing of theirs is deleted
      return null;
    },
    null,
  );
  // As the Log out form does (chrome.tsx): this browser's copy of the user's data, the IndexedDB
  // history and library among it, goes before the action runs, which ends in a redirect.
  return (
    <form
      action={run}
      onSubmit={() => {
        markLeaving();
        clearThisBrowser(uid);
        void clearStored(idbKV(uid));
      }}
      className="space-y-3"
    >
      <input type="hidden" name="uid" value={uid} />
      <label className="block text-sm">
        {rich(account, "AC18", { word: <strong>{DISCONNECT_WORD}</strong> })}
        <input name="confirm" autoComplete="off" className="mt-1 w-full rounded-md border px-3 py-2" />
      </label>
      {state?.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
      <Button type="submit" variant="destructive" disabled={pending}>
        {account("AC19")}
      </Button>
    </form>
  );
}
