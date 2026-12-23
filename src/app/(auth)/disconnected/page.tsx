import { redirect } from "next/navigation";
import { ClearUserStorage } from "@/components/clear-user-storage";
import { auth } from "@/lib/auth";
import { gateFromSession } from "@/lib/session-gate";

// The page after Disconnect (PLAN.md §12.3 step 6): the app cannot revoke a Spotify grant, so the
// person is told where to. No reads of user data. A browser that is signed in goes to /home first,
// as /login sends it, so its stores are not cleared (lane 71786 F8).
export default async function DisconnectedPage() {
  if (gateFromSession(await auth()).kind === "allowed") redirect("/home");
  return (
    <main className="flex flex-1 items-center justify-center px-9 py-6 sm:p-6">
      <ClearUserStorage />
      <div className="w-full max-w-sm space-y-4 text-center text-sm">
        <h1 className="text-2xl font-semibold tracking-tight">Disconnected</h1>
        <p>
          Your Lazy Boy account is closed and everything it held about you is being deleted; it is gone within five
          days. Lazy Boy no longer reads anything from your Spotify account.
        </p>
        <p>
          One step only you can take: remove Lazy Boy at{" "}
          <a href="https://www.spotify.com/account/apps/" className="underline underline-offset-4">
            spotify.com/account/apps
          </a>{" "}
          (Manage apps, then Remove access).
        </p>
      </div>
    </main>
  );
}
