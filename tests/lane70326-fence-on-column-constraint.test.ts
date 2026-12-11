// Lane 70326 (finding 70277-1): the meter's core fence (ops/zenbook-meter/meter-proxy.mjs) starts
// a FROM-list scan after a join's ON, and must not start one after a column constraint's ON
// inside CREATE TABLE (`REFERENCES u(id) ON DELETE CASCADE`, `ON UPDATE CASCADE`, `PRIMARY KEY
// ON CONFLICT REPLACE`): that scan ran to the next column's comma and read a column named meta,
// plays or tracks as a core table, so a telemetry CREATE TABLE got the fence's 503. Ported from
// lane 70277's lane70277-fence-on-column-constraint.test.mjs. Controls: a comma after a join's ON
// or USING still fences (150967e's restarts), and the forms neither start reaches still answer
// as before.
import { describe, expect, it } from "vitest";
import { namesCoreTable } from "../ops/zenbook-meter/meter-proxy.mjs";

describe("lane 70326: a column constraint's ON is not a FROM list", () => {
  it.each([
    "CREATE TABLE IF NOT EXISTS client_metrics2 (id INTEGER, uid TEXT REFERENCES users(id) ON DELETE CASCADE, meta TEXT)",
    "CREATE TABLE IF NOT EXISTS t (uid TEXT REFERENCES u(id) ON UPDATE CASCADE, plays INTEGER)",
    "CREATE TABLE IF NOT EXISTS budget_days2 (day TEXT PRIMARY KEY ON CONFLICT REPLACE, tracks INTEGER)",
  ])("a telemetry column constraint's ON names no core table: %s", (s) => {
    expect(namesCoreTable(s)).toBeNull();
  });

  it("control: a comma join after a JOIN's ON or USING still fences", () => {
    expect(namesCoreTable("SELECT * FROM api_log JOIN client_metrics ON 1 = 1, plays")).toBe("plays");
    expect(namesCoreTable("SELECT * FROM api_log JOIN client_metrics USING (ts), plays")).toBe("plays");
  });

  it("control: forms outside the ON and USING starts answer as before", () => {
    expect(namesCoreTable("SELECT count(*) FROM api_log, plays")).toBe("plays");
    expect(namesCoreTable("CREATE TRIGGER t AFTER INSERT ON plays BEGIN SELECT 1; END")).toBe("plays");
    expect(namesCoreTable("CREATE TABLE IF NOT EXISTS t (uid TEXT REFERENCES u(id), meta TEXT)")).toBeNull();
  });
});
