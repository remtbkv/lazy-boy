import { account } from "@/lib/copy/account";
import { rich } from "@/lib/copy/rich";
import { requirePageUser } from "@/lib/require-user";
import { DisconnectForm, ExportButton } from "./disconnect-form";

export const dynamic = "force-dynamic";

// Disconnect (RULINGS Oct 15 1:17 PM; PLAN.md §5.4, §12.3): the export first, then the typed word.
// Rem's own account is never deleted (decision 21 as ruled), so his page offers Log out only.
export default async function DisconnectPage() {
  const gate = await requirePageUser();
  return (
    <main className="mx-auto w-full max-w-lg space-y-6 p-6 text-sm">
      <h1 className="text-2xl font-semibold tracking-tight">{account("AC10")}</h1>
      {gate.admin ? (
        <p>{account("AC11")}</p>
      ) : (
        <>
          <p>{account("AC12")}</p>
          <ExportButton />
          <DisconnectForm />
          <p className="text-muted-foreground">
            {rich(account, "AC20", {
              link: (
                <a href="https://www.spotify.com/account/apps/" target="_blank" rel="noreferrer" className="underline underline-offset-4">
                  spotify.com/account/apps
                </a>
              ),
            })}
          </p>
        </>
      )}
    </main>
  );
}
