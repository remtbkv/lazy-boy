import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { auth as copy } from "@/lib/copy/auth";
import { shell } from "@/lib/copy/shell";
import { login } from "@/app/(app)/actions";
import { Button } from "@/components/ui/button";
import { ClearUserStorage } from "@/components/clear-user-storage";
import { ConsentLine } from "@/components/consent-line";
import { loginErrorCode, loginErrorMessage } from "@/lib/login-error";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[]; on?: string | string[] }>;
}) {
  const session = await auth();
  if (session && !session.error) redirect("/home");
  const { error, on } = await searchParams;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const failed = loginErrorMessage(first(error), first(on));
  const failedCode = loginErrorCode(first(error), first(on));
  // One button for everyone (Rem, Dec 21): an account Spotify does not know yet comes back to "/",
  // which asks for the request (lane 72094).

  return (
    <main className="flex flex-1 items-center justify-center px-9 py-6 sm:p-6">
      {/* No signed-in user reaches here (a live session is sent to /home above): a browser whose
          session ended elsewhere (Log out on another browser, a Disconnect, a deletion) forgets
          every user's stored data on this visit, as PLAN §6.2 layer 6 promises at the next request. */}
      <ClearUserStorage />
      <div className="w-full max-w-sm space-y-8 text-center">
        <div className="space-y-3">
          <img
            src="/lazyboy-recliner.svg"
            alt={shell("SH1")}
            // The height too (the drawing is 220x200): without it the block moved up 80 px as the logo loaded.
            className="mx-auto h-40 w-44"
          />
          <h1 className="text-2xl font-semibold tracking-tight">
            {shell("SH1")}
          </h1>
          <p className="text-sm text-muted-foreground">
            {copy("AU1")}
          </p>
        </div>
        {failed && (
          <p role="alert" className="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">
            {failed}
            {failedCode && <span className="mt-1 block text-xs text-muted-foreground">{failedCode}</span>}
          </p>
        )}
        <form action={login}>
          <Button type="submit" size="lg" className="h-[44px] sm:h-11 w-full bg-[#fafafa] font-medium text-[#0a0a0c] hover:bg-[#fafafa]/85">
            {copy("AU2")}
          </Button>
          <ConsentLine />
        </form>
      </div>
    </main>
  );
}
