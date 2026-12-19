// Lane 71726: one request as Vercel runs it, on Next's real after() machinery (next 16.2.6's
// AfterContext and workAsyncStorage, the store next/server's after() reads). The route's
// onClose is `res.on('close', cb)` (next/dist/build/templates/app-route.js), so a listener
// added after the close never fires; an after(fn) added once the callback queue has drained
// still runs, but outside every promise handed to waitUntil. The function is frozen once every
// waitUntil promise has settled: a telemetry write still in flight then is lost, which is how
// a tick's api_log row goes missing although the tick answered 200 (lane 71711: 34 of 207).
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { AfterContext } = require("next/dist/server/after/after-context.js") as {
  AfterContext: new (o: { waitUntil: (p: Promise<unknown>) => void; onClose: (cb: () => void) => void }) => unknown;
};
const { workAsyncStorage } = require("next/dist/server/app-render/work-async-storage.external.js") as {
  workAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
};

export type VercelRequest = {
  /** Run the handler inside the request scope; after() calls in it (and in what it starts) reach this request. */
  run<T>(fn: () => T): T;
  /** Send the response, run what after() holds, and freeze once every waitUntil promise settled. */
  respondAndFreeze(): Promise<void>;
  /** True once the function is frozen: a write finishing later never reached its store. */
  readonly frozen: boolean;
};

export function vercelRequest(): VercelRequest {
  const res = new EventEmitter();
  const held: Promise<unknown>[] = [];
  let frozen = false;
  const afterContext = new AfterContext({
    waitUntil: (p) => {
      held.push(p);
    },
    onClose: (cb) => {
      res.on("close", cb);
    },
  });
  const store = { afterContext };
  return {
    run: (fn) => workAsyncStorage.run(store, fn),
    async respondAndFreeze() {
      res.emit("close");
      for (let n = -1; n !== held.length; ) {
        n = held.length;
        await Promise.allSettled(held.slice());
      }
      frozen = true;
    },
    get frozen() {
      return frozen;
    },
  };
}

/** A telemetry insert to the Zenbook, which answers in `ms`: the row lands only if the function is still running. */
export function slowTelemetry(req: () => VercelRequest, ms = 40) {
  const rows: string[] = [];
  const write = async (row: string) => {
    await new Promise((r) => setTimeout(r, ms));
    if (!req().frozen) rows.push(row);
  };
  return { rows, write };
}
