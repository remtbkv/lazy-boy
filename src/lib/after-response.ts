// Fire-and-forget telemetry writes (docs/GOTCHAS.md "Two clients"). A `void` insert on the
// telemetry client is not sent before the handler returns, and Vercel suspends the function
// with the response, so the row is lost: api_log from the 2-min cron ticks went from 12-17
// rows per 10 min to 0 after the store split (lane 1903). after() runs the write once the
// response is out and keeps the function alive for it. Outside a request scope (a script, a
// test) after() throws; there the write simply runs now, as it always did.
import { after } from "next/server";

/** Run `task` after the response. Never throws and never rejects into the caller. */
export function afterResponse(task: () => Promise<unknown>): void {
  const run = () => task().catch(() => {});
  try {
    after(run);
  } catch {
    void run();
  }
}
