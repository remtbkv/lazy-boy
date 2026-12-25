import Link from "next/link";
import { redirect } from "next/navigation";
import { ClearUserStorage } from "@/components/clear-user-storage";
import { auth } from "@/lib/auth";
import { account } from "@/lib/copy/account";
import { rich } from "@/lib/copy/rich";
import { gateFromSession } from "@/lib/session-gate";

// The page after Log out (RULINGS Oct 15 1:33 PM): it says plainly that recording stopped and how
// to resume, in short rows (Rem's wording, Dec 23). No reads of user data. A browser that is signed in (Back to this page after signing in
// again) goes to /home first, as /login sends it, so its stores are not cleared and it is not told it
// is logged out (lane 71786 F8).
export default async function SignedOutPage() {
  if (gateFromSession(await auth()).kind === "allowed") redirect("/home");
  return (
    <main className="flex flex-1 items-center justify-center px-9 py-6 sm:p-6">
      <ClearUserStorage />
      <div className="w-full max-w-sm space-y-4 text-center text-sm">
        <h1 className="text-2xl font-semibold tracking-tight">{account("AC1")}</h1>
        <p>{account("AC2")}</p>
        <p>
          {rich(account, "AC3", { signIn: <Link href="/login" className="underline underline-offset-4">{account("AC4")}</Link> })}
        </p>
        <p className="text-muted-foreground">{account("AC5")}</p>
      </div>
    </main>
  );
}
