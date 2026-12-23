// Lane 70274 (finding 70190-2): the meter's core fence (ops/zenbook-meter/meter-proxy.mjs) must
// fence a schema quoted with ' as it fences one quoted with " ` or [], and a core table after a
// comma that follows a JOIN's ON or USING constraint, as it fences one after a comma in a FROM
// list. SQLite 3.53.4 runs every form below (lane 70190's sqlite_forms.py). Ported from lane
// 70190's lane70190-fence-residual-forms.test.mjs. Control: the forms 34d1b6a added still fence,
// and a column list, an ON CONFLICT upsert and a core word as a value still pass.
import { describe, expect, it } from "vitest";
import { namesCoreTable } from "../ops/zenbook-meter/meter-proxy.mjs";

describe("lane 70274: the fence's residual forms", () => {
  it.each([
    "DELETE FROM 'main'.'plays'",
    "UPDATE 'main'.'plays' SET skipped = 1",
    "INSERT INTO 'main'.'meta' (key, value) VALUES ('k', 'v')",
    "SELECT * FROM api_log, 'main'.'plays'",
  ])("a single-quoted schema is a quoted schema: %s", (s) => {
    expect(namesCoreTable(s)).not.toBeNull();
  });

  it.each([
    "SELECT * FROM api_log JOIN client_metrics ON 1 = 1, plays",
    "SELECT * FROM api_log JOIN client_metrics USING (ts), plays",
  ])("a comma join after a JOIN's ON or USING constraint: %s", (s) => {
    expect(namesCoreTable(s)).not.toBeNull();
  });

  it("control: the forms 34d1b6a added still fence, telemetry still passes", () => {
    expect(namesCoreTable('DELETE FROM "main"."plays"')).toBe("plays");
    expect(namesCoreTable("SELECT count(*) FROM api_log, plays")).toBe("plays");
    expect(namesCoreTable("SELECT meta FROM client_metrics ORDER BY ts, meta")).toBeNull();
    expect(namesCoreTable("INSERT INTO api_log (path, note) VALUES ('x', 'plays')")).toBeNull();
    expect(namesCoreTable("SELECT * FROM api_log a JOIN client_metrics c ON a.ts = c.ts WHERE a.path = 'x'")).toBeNull();
    expect(
      namesCoreTable("INSERT INTO usage_ledger (day, v) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET v = excluded.v, day = excluded.day"),
    ).toBeNull();
    // Lane 70326 (finding 70277-1): a column constraint's ON and a target-less upsert start no list.
    expect(
      namesCoreTable("CREATE TABLE IF NOT EXISTS client_metrics2 (id INTEGER, uid TEXT REFERENCES users(id) ON DELETE CASCADE, meta TEXT)"),
    ).toBeNull();
    expect(namesCoreTable("CREATE TABLE IF NOT EXISTS t (uid TEXT REFERENCES u(id) ON UPDATE CASCADE, plays INTEGER)")).toBeNull();
    expect(namesCoreTable("CREATE TABLE IF NOT EXISTS budget_days2 (day TEXT PRIMARY KEY ON CONFLICT REPLACE, tracks INTEGER)")).toBeNull();
    expect(
      namesCoreTable("INSERT INTO client_metrics (ts, meta) VALUES (?, ?) ON CONFLICT DO UPDATE SET ts = excluded.ts, meta = excluded.meta"),
    ).toBeNull();
  });
});
