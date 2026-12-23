// Lane 70433: rows that pin scripts/script-user.mjs against the hand mutants
// tests/scripts-user.test.ts lets through. scriptUser is called directly; checkScriptDb gets a
// stub client (no database, no network) and a process.exit that throws, so a refusal is seen.
import { afterEach, describe, expect, it, vi } from "vitest";
import { processEnv } from "./child-env";
import { checkScriptDb, scriptUser, ScriptUserError } from "../scripts/script-user.mjs";

const OWNER = "ownerownerow";
const OTHER = "bbbbbbbbbbbb";
const REMOTE = "libsql://lazyboy-example.turso.io";

type Row = Record<string, unknown>;
const stub = (rows: Row[] | Error) => ({
  execute: async () => {
    if (rows instanceof Error) throw rows;
    return { rows };
  },
});

/** checkScriptDb's answer: "pass", or "exit <code>: <stderr>". */
async function verdict(rows: Row[] | Error, url: string): Promise<string> {
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await checkScriptDb(stub(rows), { uid: OWNER }, url);
    return "pass";
  } catch (e) {
    return `${(e as Error).message}: ${err.mock.calls.map((c) => c.join(" ")).join(" ")}`;
  } finally {
    exit.mockRestore();
    err.mockRestore();
  }
}

afterEach(() => vi.restoreAllMocks());

describe("scriptUser: the uid shape", () => {
  it("refuses a short uid even when OWNER_UID is that same short value (S1)", async () => {
    // scriptUser is async since lane 71764 (a friend's row is read from the app database).
    await expect(scriptUser(["--user", "abc"], processEnv({ OWNER_UID: "abc" }))).rejects.toThrow(ScriptUserError);
    await expect(scriptUser(["--user", "abcdefghijk"], processEnv({ OWNER_UID: "abcdefghijk" }))).rejects.toThrow(ScriptUserError);
  });
});

describe("checkScriptDb", () => {
  it("passes the owner's database, local or remote", async () => {
    expect(await verdict([{ value: OWNER }], "file:/x/a.db")).toBe("pass");
    expect(await verdict([{ value: OWNER }], REMOTE)).toBe("pass");
  });

  it("refuses another owner's database with exit 2, local or remote", async () => {
    expect(await verdict([{ value: OTHER }], "file:/x/a.db")).toMatch(/^exit 2: .*belongs to bbbbbbbbbbbb/);
    expect(await verdict([{ value: OTHER }], REMOTE)).toMatch(/^exit 2: .*belongs to bbbbbbbbbbbb/);
  });

  it("passes a local file that names no owner (S12, S14)", async () => {
    expect(await verdict([], "file:/x/scratch.db")).toBe("pass");
    expect(await verdict(new Error("SQLITE_ERROR: no such table: meta"), "file:/x/empty.db")).toBe("pass");
  });

  it("refuses a remote database that names no owner, with exit 2 (S12, S13)", async () => {
    expect(await verdict([], REMOTE)).toMatch(/^exit 2: .*names no owner/);
  });

  it("refuses a remote database whose owner read fails, with exit 2 (S15)", async () => {
    expect(await verdict(new Error("fetch failed"), REMOTE)).toMatch(/^exit 2: .*names no owner/);
  });
});
