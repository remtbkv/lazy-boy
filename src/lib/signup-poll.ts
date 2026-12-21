// The waiting screen's two browser steps (lane 72094), apart from React so they are tested without a
// DOM: the poll that asks "/" again while the tab is visible, and the approved screen's one sign-in.

/** How often the waiting screen re-renders "/" (one request row read) while its tab is visible. */
export const PENDING_POLL_MS = 10_000;

type Doc = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;

/** Calls `refresh` every `everyMs` while `doc` is visible, and at once when it becomes visible
 *  again; a hidden tab asks nothing. Returns the stop. */
export function startPendingPoll(refresh: () => void, doc: Doc = document, everyMs = PENDING_POLL_MS): () => void {
  const check = () => {
    if (doc.visibilityState === "visible") refresh();
  };
  const timer = setInterval(check, everyMs);
  doc.addEventListener("visibilitychange", check);
  return () => {
    clearInterval(timer);
    doc.removeEventListener("visibilitychange", check);
  };
}

/** Submits the approved screen's Connect form once, however often its effect runs (React's strict
 *  mode runs it twice in development). */
export function submitOnce(form: { requestSubmit(): void } | null, sent: { current: boolean }): void {
  if (sent.current || !form) return;
  sent.current = true;
  form.requestSubmit();
}
