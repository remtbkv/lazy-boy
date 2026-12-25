import { requirePageUser } from "@/lib/require-user";
import { SpotifyMark } from "@/components/spotify-mark";
import { DisconnectForm, ExportButton } from "./disconnect-form";

export const dynamic = "force-dynamic";

// Disconnect (RULINGS Oct 15 1:17 PM; PLAN.md §5.4, §12.3): the export first, then the typed word.
// Rem's own account is never deleted (decision 21 as ruled), so his page offers Log out only.
export default async function DisconnectPage() {
  const gate = await requirePageUser();
  return (
    <main className="mx-auto w-full max-w-lg space-y-6 p-6 text-sm">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Disconnect</h1>
        <SpotifyMark />
      </div>
      {gate.admin ? (
        <p>
          This is Rem&apos;s account, and nothing in Lazy Boy ever deletes its data. Log out stops the recording and
          signs out every browser.
        </p>
      ) : (
        <>
          <p>
            Disconnect closes your Lazy Boy account and deletes everything it holds about you, within five days. Lazy Boy
            keeps no backups of your data, so this cannot be undone. Download your history first if you want a copy.
          </p>
          <ExportButton />
          <DisconnectForm />
          <p className="text-muted-foreground">
            Navigate to{" "}
            <a href="https://www.spotify.com/account/apps/" target="_blank" rel="noreferrer" className="underline underline-offset-4">
              spotify.com/account/apps
            </a>{" "}
            to remove Lazy Boy fully, although it will not read anything further from you.
          </p>
        </>
      )}
    </main>
  );
}
