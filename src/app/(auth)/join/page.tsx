import { redirect } from "next/navigation";
import { isSignupError } from "@/lib/signup-copy";

export const dynamic = "force-dynamic";

// /join: "/" holds the request form and the request's state since lane 72094 (Rem, Dec 21), so this
// sends every visitor there, reading nothing. POST /api/join and the join link still answer here;
// their refusal (?error=, when "/" has a line for it) goes along, and the request cookie they set is
// what "/" reads.
export default async function JoinPage({ searchParams }: { searchParams: Promise<{ error?: string | string[] }> }) {
  const { error } = await searchParams;
  const code = Array.isArray(error) ? error[0] : error;
  redirect(isSignupError(code) ? `/?error=${code}` : "/");
}
