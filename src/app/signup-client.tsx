"use client";

// The browser half of "/"'s sign-up screens (lane 72094): the waiting screen's poll and the approved
// screen's sign-in, which starts by itself. Their steps are lib/signup-poll.ts.
import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { login } from "@/app/(app)/actions";
import { Button } from "@/components/ui/button";
import { ConsentLine } from "@/components/consent-line";
import { startPendingPoll, submitOnce } from "@/lib/signup-poll";

/** Re-renders "/" while the tab is visible, so the approval shows without a reload. */
export function PendingPoll() {
  const router = useRouter();
  useEffect(() => startPendingPoll(() => router.refresh()), [router]);
  return null;
}

/** The approved screen's Connect Spotify, submitted on mount; the button stays for a browser where
 *  the submit does not go through, with /login's consent line under it (71779 C5). */
export function AutoConnect({ label, className }: { label: string; className: string }) {
  const form = useRef<HTMLFormElement>(null);
  const sent = useRef(false);
  useEffect(() => submitOnce(form.current, sent), []);
  return (
    <form ref={form} action={login}>
      <Button type="submit" size="lg" className={className}>
        {label}
      </Button>
      <ConsentLine />
    </form>
  );
}
