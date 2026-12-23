import { captureHealthMessage, isNewStoreNote, type CaptureHealth } from "@/lib/capture-health";
import { cn } from "@/lib/utils";

// One line when listen history has stopped being recorded (burn review 2026-10-03, M1): every
// capture failure found that night had been silent for weeks. Same quiet shape as
// RateLimitNotice, in the warning colour — this one needs action, not patience. A friend's new
// store (no step has succeeded yet) gets a note in RateLimitNotice's muted colour instead, since
// nothing is wrong (lane 71740 A1).
export function CaptureHealthNotice({ health, admin }: { health: CaptureHealth | null; admin: boolean }) {
  if (!health || health.ok) return null;
  return (
    <p className={cn("den-home-band shrink-0 text-[13px] sm:text-[0.8125rem]", isNewStoreNote(health, admin) ? "text-muted-foreground" : "text-amber-400/90")}>
      {captureHealthMessage(health, admin)}
    </p>
  );
}
