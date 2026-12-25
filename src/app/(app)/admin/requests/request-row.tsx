"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { useUid } from "@/components/user-context";
import type { AdminDecision } from "@/lib/admin-requests";
import { tabAction } from "@/lib/tab-action";
import { decideRequestAction, joinLinkAction } from "./actions";

const LABEL: Record<AdminDecision, string> = { approve: "Approve", added: "Added", decline: "Decline" };

function CopyButton({ text, what }: { text: string; what: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? "Copied" : `Copy ${what}`}
    </Button>
  );
}

export function RequestRow(p: { id: string; name: string; email: string; decisions: AdminDecision[]; linkable?: boolean }) {
  const router = useRouter();
  const uid = useUid();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  return (
    <li className="space-y-2 rounded-md border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{p.name}</span>
        <CopyButton text={p.name} what="name" />
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="break-all">{p.email}</span>
        <CopyButton text={p.email} what="e-mail" />
      </div>
      <div className="flex gap-2">
        {/* The first decision is the row's main one, so it alone is the filled button. */}
        {p.decisions.map((d, i) => (
          <Button
            key={d}
            type="button"
            variant={i === 0 ? "default" : "outline"}
            disabled={pending}
            onClick={() =>
              start(async () => {
                setError(null);
                const r = await tabAction(uid, decideRequestAction(uid, p.id, d));
                if (!r.ok) setError(r.error);
                router.refresh();
              })
            }
          >
            {LABEL[d]}
          </Button>
        ))}
        {p.linkable ? (
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() =>
              start(async () => {
                setError(null);
                setNote(null);
                const r = await tabAction(uid, joinLinkAction(uid, p.id));
                if (!r.ok) return setError(r.error);
                await navigator.clipboard.writeText(`${window.location.origin}${r.path}`);
                setNote("Link copied. It replaces any earlier link and works for 14 days from approval.");
              })
            }
          >
            Copy link for {p.name}
          </Button>
        ) : null}
      </div>
      {error ? <p className="text-destructive">{error}</p> : null}
      {note ? <p className="text-muted-foreground">{note}</p> : null}
    </li>
  );
}
