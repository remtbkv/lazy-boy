"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { useUid } from "@/components/user-context";
import type { AdminDecision } from "@/lib/admin-requests";
import { admin } from "@/lib/copy/admin";
import { tabAction } from "@/lib/tab-action";
import { decideRequestAction, joinLinkAction } from "./actions";

const LABEL = { approve: "AD4", added: "AD5", decline: "AD6" } as const satisfies Record<AdminDecision, string>;

function CopyButton({ text, label }: { text: string; label: string }) {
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
      {copied ? admin("AD9") : label}
    </Button>
  );
}

export function RequestRow(p: { id: string; name: string; email: string; decisions: AdminDecision[]; linkable?: boolean }) {
  const router = useRouter();
  const uid = useUid();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  return (
    <li className="space-y-2 rounded-md border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{p.name}</span>
        <CopyButton text={p.name} label={admin("AD7")} />
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="break-all">{p.email}</span>
        <CopyButton text={p.email} label={admin("AD8")} />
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
            {admin(LABEL[d])}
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
                setLink(null);
                const r = await tabAction(uid, joinLinkAction(uid, p.id));
                if (!r.ok) return setError(r.error);
                const url = `${window.location.origin}${r.path}`;
                // A phone can refuse a copy that waited on the server for longer than its tap counts:
                // show the address, and its own Copy link copies inside a new tap (lane 72776).
                try {
                  await navigator.clipboard.writeText(url);
                } catch {
                  return setLink(url);
                }
                setNote(admin("AD11"));
              })
            }
          >
            {admin("AD10", { name: p.name })}
          </Button>
        ) : null}
      </div>
      {error ? <p className="text-destructive">{error}</p> : null}
      {note ? <p className="text-muted-foreground">{note}</p> : null}
      {link ? (
        <div className="flex items-center justify-between gap-2">
          <span className="break-all">{link}</span>
          <CopyButton text={link} label={admin("AD19")} />
        </div>
      ) : null}
    </li>
  );
}
