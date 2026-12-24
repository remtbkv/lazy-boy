import { notFound } from "next/navigation";
import { requirePageUser } from "@/lib/require-user";

export const dynamic = "force-dynamic";

// Every address that matches no page lands here (lane 72722). /usage and /admin/requests answer
// anyone but the admin with requirePageUser, then notFound() into (app)/not-found.tsx; before this
// page an unknown address got Next's built-in 404 outside the app's layout, so a friend could tell
// an admin page from an address that does not exist. Rem, Dec 23, 2026, on /usage: "I don't know
// why anyone else should be able to open that or even know that it exists." Same gate, same
// not-found, so the two answers are the same. No read past the gate.
export default async function MissingPage(): Promise<never> {
  await requirePageUser();
  notFound();
}
