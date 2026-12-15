import { login } from "@/app/(app)/actions";
import { Button } from "@/components/ui/button";

// Decision 20 as ruled (RULINGS Oct 15 1:17 PM): a session whose Spotify grant has died gets a
// short, helpful error saying what happened and what to do, then the sign-in; never a silent
// redirect. No session read here: requirePageUser sends a dead grant (session-gate.ts's
// `deadGrant`: the token row is gone, after a dead refresh or a Log out elsewhere) to this page.
// While the row is gone the cron tick skips the harvest ("no token", api/cron/sync/route.ts).
export default function ReconnectPage() {
  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <div className="w-full max-w-sm space-y-4 text-center text-sm">
        <h1 className="text-2xl font-semibold tracking-tight">Lazy Boy needs you to sign in again</h1>
        <p>
          Lazy Boy no longer has a working Spotify sign-in for your account, so it has stopped recording your
          listening. Your history so far is kept.
        </p>
        <p>
          Sign in again to pick up where you left off. Songs you played in the meantime come back as far as
          Spotify&apos;s recently played list reaches: your last 50.
        </p>
        <form action={login}>
          <Button type="submit" size="lg" className="h-[44px] w-full font-medium">
            Sign in again
          </Button>
        </form>
      </div>
    </main>
  );
}
