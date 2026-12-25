// One server-error row per failure the user sees only as a sentence (client_metrics, which /usage lists): the
// caller, then Spotify's status and body or the error's name and text, ids scrubbed as instrumentation.ts's rows
// are, with no user on the row. A SpotifyError holds the response alone, never the request or its token. Written
// after the response, never awaited (the telemetry store is the Zenbook, static check S7). Never throws.
import { afterResponse } from "@/lib/after-response";
import { recordClientMetrics } from "@/lib/db";
import { scrubErrorMessage } from "@/lib/error-scrub";
import { SpotifyError } from "@/lib/spotify/client";

export function logFailure(source: string, e: unknown): void {
  const text =
    e instanceof SpotifyError ? `spotify ${e.status} ${e.message}` : e instanceof Error ? `${e.name}: ${e.message}` : `thrown: ${String(e)}`;
  const meta = scrubErrorMessage(text).slice(0, 500);
  afterResponse(() => recordClientMetrics([{ session: "server", page: source, event: "server-error", value: null, meta }]));
}
