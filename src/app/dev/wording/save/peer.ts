// Which computer a request came from, by its socket. A route handler is given headers alone, and a
// caller writes those itself, so under `next dev` src/instrumentation.ts has Node report the other
// end of each request's connection as it arrives, and the save route reads it from there.
import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";

// On globalThis: instrumentation and the route are separate bundles in one process.
const g = globalThis as unknown as { __lbWordingPeer?: AsyncLocalStorage<string | undefined> };

/** Start noting each request's peer address, once per process. */
export function watchPeers(): void {
  if (g.__lbWordingPeer) return;
  const peers = (g.__lbWordingPeer = new AsyncLocalStorage());
  subscribe("http.server.request.start", (m) => peers.enterWith((m as { request: { socket: { remoteAddress?: string } } }).request.socket.remoteAddress));
}

const LOOPBACK = /^(::ffff:)?127\.\d+\.\d+\.\d+$|^::1$/;

/** Is this request's socket from this computer? False when the address is not known. */
export function fromThisComputer(): boolean {
  return LOOPBACK.test(g.__lbWordingPeer?.getStore() ?? "");
}
