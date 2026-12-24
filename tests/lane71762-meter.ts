// Lane 71762 (from lane 71716, dc614080): a statement meter on every libSQL client the app opens, keyed by the client's URL
// (one file per database in the rehearsal), so a tick's store cost can be read per user. It counts
// statements sent, rows returned and rows affected (written, index entries not counted); a local file reports no rows-read figure, so rows returned is a
// lower bound on what Turso would bill as rows read. No app imports here: the test files mock
// @libsql/client with `meteredLibsql`, and app modules load that mock.
type Tally = { stmts: number; rows: number; written: number };
type MeterState = { on: boolean; byUrl: Map<string, Tally> };
const g = globalThis as unknown as { __lb71762Meter?: MeterState };
export const meter: MeterState = (g.__lb71762Meter ??= { on: false, byUrl: new Map() });

function tally(url: string, stmts: number, rows: number, written = 0): void {
  if (!meter.on) return;
  const t = meter.byUrl.get(url) ?? { stmts: 0, rows: 0, written: 0 };
  t.stmts += stmts;
  t.rows += rows;
  t.written += written;
  meter.byUrl.set(url, t);
}

export function resetMeter(): void {
  meter.byUrl.clear();
}

/** Snapshot keyed by database file name (`app`, `lazyboy`, `lb-u-<uid>`). */
export function meterSnapshot(): Record<string, Tally> {
  const out: Record<string, Tally> = {};
  for (const [url, t] of meter.byUrl) {
    const name = url.replace(/^file:/, "").split("/").pop()!.replace(/\.db$/, "");
    const cur = out[name] ?? { stmts: 0, rows: 0, written: 0 };
    out[name] = { stmts: cur.stmts + t.stmts, rows: cur.rows + t.rows, written: cur.written + t.written };
  }
  return out;
}

type AnyClient = Record<string, unknown> & {
  execute: (...a: unknown[]) => Promise<{ rows: unknown[]; rowsAffected: number }>;
  batch: (s: unknown[], ...a: unknown[]) => Promise<{ rows: unknown[]; rowsAffected: number }[]>;
  executeMultiple?: (sql: string) => Promise<void>;
};

export function meteredLibsql<M extends { createClient: (cfg: { url: string }) => unknown }>(real: M): M {
  return {
    ...real,
    createClient: (cfg: { url: string }) => {
      const c = real.createClient(cfg) as AnyClient;
      const url = cfg.url;
      return new Proxy(c, {
        get(target, prop, recv) {
          if (prop === "execute") {
            return async (...a: unknown[]) => {
              const r = await target.execute(...a);
              tally(url, 1, r.rows.length, r.rowsAffected);
              return r;
            };
          }
          if (prop === "batch") {
            return async (s: unknown[], ...a: unknown[]) => {
              const r = await target.batch(s, ...a);
              tally(url, s.length, r.reduce((n, x) => n + x.rows.length, 0), r.reduce((n, x) => n + x.rowsAffected, 0));
              return r;
            };
          }
          if (prop === "executeMultiple") {
            return async (sql: string) => {
              await target.executeMultiple!(sql);
              tally(url, sql.split(";").filter((x) => x.trim()).length, 0);
            };
          }
          const v = Reflect.get(target, prop, recv);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    },
  } as M;
}
