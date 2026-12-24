import { redirect } from "next/navigation";
import { ClearUserStorage } from "@/components/clear-user-storage";
import { auth } from "@/lib/auth";
import { account } from "@/lib/copy/account";
import { rich } from "@/lib/copy/rich";
import { gateFromSession } from "@/lib/session-gate";

// The page after Disconnect (PLAN.md §12.3 step 6): the app cannot revoke a Spotify grant, so the
// person is told where to, in short rows (Rem's wording, Dec 23). No reads of user data. A browser that is signed in goes to /home first,
// as /login sends it, so its stores are not cleared (lane 71786 F8).
export default async function DisconnectedPage() {
  if (gateFromSession(await auth()).kind === "allowed") redirect("/home");
  return (
    <main className="flex flex-1 items-center justify-center px-9 py-6 sm:p-6">
      <ClearUserStorage />
      <div className="w-full max-w-sm space-y-4 text-center text-sm">
        <h1 className="text-2xl font-semibold tracking-tight">{account("AC26")}</h1>
        <p>{account("AC27")}</p>
        <p>{account("AC28")}</p>
        <p>
          {rich(account, "AC29", {
            link: (
              <a href="https://www.spotify.com/account/apps/" className="underline underline-offset-4">
                spotify.com/account/apps
              </a>
            ),
          })}
        </p>
      </div>
    </main>
  );
}
