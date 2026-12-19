"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import type { AdminDecision } from "@/lib/admin-requests";
import { decideRequestAction } from "./actions";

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

export function RequestRow(p: { id: string; name: string; email: string; stateLine: string; decisions: AdminDecision[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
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
      <p className="text-muted-foreground">{p.stateLine}</p>
      <div className="flex gap-2">
        {p.decisions.map((d) => (
          <Button
            key={d}
            type="button"
            variant={d === "decline" ? "outline" : "default"}
            disabled={pending}
            onClick={() =>
              start(async () => {
                setError(null);
                const r = await decideRequestAction(p.id, d);
                if (!r.ok) setError(r.error);
                router.refresh();
              })
            }
          >
            {LABEL[d]}
          </Button>
        ))}
      </div>
      {error ? <p className="text-destructive">{error}</p> : null}
    </li>
  );
}
