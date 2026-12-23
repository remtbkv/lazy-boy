// The bundle's entry (build.mjs → dist/worker.mjs). `--dry-run` runs dry-run.ts against fakes and
// exits 0 when every check passes; otherwise the live worker, until systemd stops it.
import { workerTickDeps } from "./deps";
import { runDryRun } from "./dry-run";
import { liveWorker, runForever } from "./worker";

async function main(): Promise<number> {
  if (process.argv.includes("--dry-run")) {
    const r = await runDryRun();
    console.log(JSON.stringify(r, null, 2));
    return r.pass ? 0 : 1;
  }
  const { worker, config } = liveWorker(process.env, ({ lease, net, after, signups, friendsLinking }) =>
    workerTickDeps({ tokenFor: (uid) => lease.tokenFor(uid), dropToken: (uid) => lease.drop(uid), net, after, signups, friendsLinking }),
  );
  let stopping = false;
  process.on("SIGTERM", () => (stopping = true));
  process.on("SIGINT", () => (stopping = true));
  console.log(`[worker] started, a tick every ${config.cadenceMs} ms`);
  await runForever(worker, config.cadenceMs, () => stopping);
  console.log("[worker] stopped");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`[worker] ${e instanceof Error ? e.message : "failed"}`);
    process.exit(1);
  },
);
