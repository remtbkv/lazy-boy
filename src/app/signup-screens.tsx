// "/"'s sign-up screens (lane 72094), laid out as Rem's review page draws them
// (~/lazyboy-review/2026-12-21_signup-flow/index.html): the panda on top, one centered column, the
// off-white pill button. Every line is lib/signup-copy.ts's; which screen shows is pending-request.ts
// homeScreen's.
import type { ReactNode } from "react";
import { login } from "@/app/(app)/actions";
import { Button } from "@/components/ui/button";
import { ClearUserStorage } from "@/components/clear-user-storage";
import { ConsentLine } from "@/components/consent-line";
import type { HomeScreen } from "@/lib/pending-request";
import { SIGNUP_COPY as C, signupErrorLine } from "@/lib/signup-copy";
import { shell } from "@/lib/copy/shell";
import { AutoConnect, PendingPoll } from "./signup-client";

// /login's Connect Spotify (its off-white, Dec 20).
const PILL = "h-[44px] sm:h-11 w-full bg-[#fafafa] font-medium text-[#0a0a0c] hover:bg-[#fafafa]/85";
const FIELD = "mt-[5px] block h-10 w-full rounded-lg border border-border bg-[#0f0f12] px-3 text-sm text-foreground";

function Frame({ children }: { children: ReactNode }) {
  return (
    <main className="flex flex-1 items-center justify-center px-9 py-6 sm:p-6">
      {/* A friend's sign-in starts here: this browser forgets every user's stored data first, as /login
          does (lane 71737 F3), so a shared browser does not keep the last person's library and history. */}
      <ClearUserStorage />
      <div className="flex w-full max-w-sm flex-col gap-4 text-center">
        {/* The height too (the drawing is 220x200), so the form does not move as the logo loads. */}
        <img src="/lazyboy-recliner.svg" alt={shell("SH1")} className="mx-auto h-[6.8125rem] w-[7.5rem]" />
        {children}
      </div>
    </main>
  );
}

const Title = ({ children }: { children: ReactNode }) => <h1 className="text-[1.375rem] font-semibold tracking-tight">{children}</h1>;
// Centered, a new line after the first sentence (Rem, Dec 23: the Sent note; justified short
// lines spread their words apart).
const TwoLines = ({ text }: { text: string }) => {
  const cut = text.indexOf(". ") + 1;
  return (
    <p className="text-center text-pretty text-[0.78125rem] text-muted-foreground">
      {cut > 0 ? (
        <>
          {text.slice(0, cut)} <br />
          {text.slice(cut + 1)}
        </>
      ) : (
        text
      )}
    </p>
  );
};
const Alert = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">
    {children}
  </p>
);

// No consent line under these Connect Spotify buttons: a person here saw /login's or the form's line
// first (Rem, Dec 23: "if you're in this page, you already seen it once").
function Connect({ label }: { label: string }) {
  return (
    <form action={login}>
      <Button type="submit" size="lg" className={PILL}>
        {label}
      </Button>
    </form>
  );
}

// Two fields and one button (Rem, Dec 21, 12:42 AM). No terms box: the consent line covers the
// request (Rem's ruling, Dec 21, 12:43 AM), so the form posts the acceptance POST /api/join requires.
// The form screen shows that line above its submit (`consent`): it is the first screen on every path
// into a request, and an old link's /?error=link reaches it without passing /login (review of
// fix/72724-pages). The mismatch screen's copy of the form comes after it and has none.
function RequestForm({ consent = false }: { consent?: boolean }) {
  return (
    <form method="post" action="/api/join" className="flex flex-col gap-4 text-left">
      <input type="hidden" name="agree" value="on" />
      <label className="block text-[0.8125rem]">
        {C.form.name}
        <input name="name" required maxLength={80} autoComplete="name" className={FIELD} />
      </label>
      <label className="block text-[0.8125rem]">
        {C.form.email}
        <input name="email" type="email" required maxLength={254} autoComplete="email" className={FIELD} />
      </label>
      {consent && <ConsentLine />}
      <Button type="submit" size="lg" className={PILL}>
        {C.form.button}
      </Button>
    </form>
  );
}

export function SignupScreen({ screen }: { screen: Exclude<HomeScreen, { kind: "redirect" }> }) {
  switch (screen.kind) {
    case "form":
      return (
        <Frame>
          <Title>{C.form.title}</Title>
          <p className="text-sm text-muted-foreground">{C.form.sub}</p>
          {screen.error && signupErrorLine(screen.error) && <Alert>{signupErrorLine(screen.error)}</Alert>}
          <RequestForm consent />
        </Frame>
      );
    case "pending":
      return (
        <Frame>
          <Title>{C.pending.title}</Title>
          <TwoLines text={C.pending.note} />
          <PendingPoll />
        </Frame>
      );
    case "approved":
      return (
        <Frame>
          <Title>{C.approved.title}</Title>
          <TwoLines text={C.approved.note} />
          <AutoConnect label={C.approved.button} className={PILL} />
        </Frame>
      );
    case "mismatch":
      return (
        <Frame>
          <Alert>{(screen.error && signupErrorLine(screen.error)) || C.mismatch.note}</Alert>
          <Connect label={C.mismatch.button} />
          <RequestForm />
        </Frame>
      );
    case "declined":
      return (
        <Frame>
          <Title>{C.declined.title}</Title>
          <TwoLines text={C.declined.note} />
          <Connect label={C.declined.button} />
        </Frame>
      );
  }
}
