// Lane 71778: the Zenbook approver's pass (ops/zenbook-approver/approver.mjs) against fakes of the
// admin API (served over HTTP), the mailbox and the Spotify allowlist driver: Rem's ok, his no, a
// blocked dashboard, a full list, duplicate replies, a crash at each step then a rerun, the lock,
// the dry run, and that no log line carries a friend's name or e-mail.
//
// APPROVER_UNDER_TEST and FAKES_UNDER_TEST point the suite at other copies of approver.mjs and
// fakes/ (the lane's mutants).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const DIR = path.resolve(__dirname, "../ops/zenbook-approver");
const TARGET = process.env.APPROVER_UNDER_TEST ?? path.join(DIR, "approver.mjs");
const FAKES = process.env.FAKES_UNDER_TEST ?? path.join(DIR, "fakes");

// Typed loosely on purpose: the modules are plain .mjs, loaded by path so a mutant can stand in.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

async function load(): Promise<{ approver: Any; fakeApi: Any; fakeMail: Any; fakeDriver: Any }> {
  return {
    approver: await import(/* @vite-ignore */ TARGET),
    fakeApi: await import(/* @vite-ignore */ path.join(FAKES, "api.mjs")),
    fakeMail: await import(/* @vite-ignore */ path.join(FAKES, "mail.mjs")),
    fakeDriver: await import(/* @vite-ignore */ path.join(FAKES, "spotify-allowlist.mjs")),
  };
}

class Crash extends Error {
  constructor(at: string) {
    super(`simulated crash after ${at}`);
    this.name = "Crash";
  }
}

const homes: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (homes.length) fs.rmSync(homes.pop()!, { recursive: true, force: true });
});

const A = { id: "r1", name: "Ada Friend", email: "ada@example.invalid", state: "pending" };
const B = { id: "r2", name: "Bo Friend", email: "bo@example.invalid", state: "pending" };

// One rig = one Zenbook home + the fakes. pass() is one run of the process: it reloads state.json,
// and a crash point ends every effect after it (each later call throws, nothing more is saved),
// as a killed process would.
async function rig(opts: { requests?: Any[]; decisions?: Any[]; entries?: Any[]; blockedPage?: string | null; consume?: boolean; revoked?: boolean; seatsFull?: boolean; hook?: (call: Any) => void } = {}) {
  const { approver, fakeApi, fakeMail, fakeDriver } = await load();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lb-approver-test-"));
  homes.push(home);
  const server = await fakeApi.startFakeApi({ requests: opts.requests ?? [], revoked: opts.revoked ?? false, seatsFull: opts.seatsFull ?? false, hook: opts.hook });
  closers.push(() => server.close());
  const mail = fakeMail.createFakeMail({ decisions: opts.decisions ?? [], consume: opts.consume ?? false });
  const driver = fakeDriver.createFakeDriver({ entries: opts.entries ?? [], blockedPage: opts.blockedPage ?? null });
  const stateFile = path.join(home, "state.json");
  const logs: string[] = [];
  let clock = Date.parse("2026-12-19T08:00:00.000Z");

  async function pass({ dryRun = false, crashAfter = null as string | null } = {}) {
    const world = { dead: false };
    const wrap = (name: string, fn: (...a: Any[]) => Promise<Any>, label: (...a: Any[]) => string) =>
      async (...args: Any[]) => {
        if (world.dead) throw new Error("the process is dead");
        const r = await fn(...args);
        if (crashAfter && crashAfter === `${name}:${label(...args)}`) {
          world.dead = true;
          throw new Crash(crashAfter);
        }
        return r;
      };
    const api = approver.apiClient({ appUrl: server.url, secret: server.secret });
    const state = approver.loadState(stateFile);
    const out = await approver.runPass({
      api: {
        list: wrap("list", api.list, (s) => s),
        post: wrap("post", api.post, (id, action) => `${id}:${action}`),
      },
      mail: {
        sendApprovalRequest: wrap("send", mail.sendApprovalRequest, (r) => r.id),
        readDecisions: wrap("read", mail.readDecisions, () => ""),
        sendNotice: wrap("notice", mail.sendNotice, () => ""),
      },
      driver: {
        list: wrap("dlist", driver.list, () => ""),
        add: wrap("add", driver.add, (r) => r.email),
        remove: wrap("remove", driver.remove, (r) => r.email),
      },
      state,
      persist: () => {
        if (!world.dead) approver.saveState(stateFile, state);
      },
      spotifyStateMtimeMs: () => {
        try {
          return fs.statSync(path.join(home, "spotify-state.json")).mtimeMs;
        } catch {
          return null;
        }
      },
      log: (level: string, msg: string) => logs.push(`${level}: ${msg}`),
      dryRun,
      now: () => clock,
      // Lane 71796: this suite pins the e-mail channel with a verified robot; the push channel's
      // pass is lane71796-approver-push.test.ts.
      channel: "email",
      listVerified: true,
    });
    return out;
  }

  return {
    approver,
    fakeDriver,
    home,
    server,
    mail,
    driver,
    logs,
    stateFile,
    pass,
    state: () => JSON.parse(fs.readFileSync(stateFile, "utf8")),
    advance: (ms: number) => {
      clock += ms;
    },
    // Rem signs in again: a spotify-state.json newer than any block so far.
    refreshSpotifyState: () => {
      const f = path.join(home, "spotify-state.json");
      fs.writeFileSync(f, "{}");
      const t = (clock + 60_000) / 1000;
      fs.utimesSync(f, t, t);
    },
    adds: () => driver.calls.filter((c: string) => c === "add").length,
  };
}

const ok = (id: string, n = 1) => ({ id, decision: "ok", messageId: `<reply-${id}-${n}@rem>` });
const no = (id: string, n = 1) => ({ id, decision: "no", messageId: `<no-${id}-${n}@rem>` });

describe("approver pass: Rem's ok", () => {
  it("mails Rem once, then on ok POSTs rem_ok, adds to the allowlist, POSTs allowlisted and approve; later passes do nothing", async () => {
    const r = await rig({ requests: [A] });
    await r.pass();
    expect(r.mail.sent.map((m: Any) => m.id)).toEqual(["r1"]);
    expect(r.state().sent.r1.messageId).toBe(r.mail.sent[0].messageId);
    expect(r.server.posts()).toEqual([]);
    expect(r.driver.calls).toEqual([]);

    r.mail.decisions.push(ok("r1"));
    await r.pass();
    expect(r.server.posts()).toEqual(["r1:rem_ok", "r1:allowlisted", "r1:approve"]);
    expect(r.driver.calls).toEqual(["add"]);
    expect(r.driver.entries).toEqual([{ name: A.name, email: A.email }]);
    expect(r.server.stateOf("r1")).toBe("approved");
    expect(r.state().inflight).toEqual({});

    for (let i = 0; i < 3; i++) {
      r.advance(31 * 60 * 1000); // past a sweep each time
      await r.pass();
    }
    expect(r.server.posts()).toHaveLength(3);
    expect(r.adds()).toBe(1);
    expect(r.mail.sent).toHaveLength(1);
    expect(r.mail.notices).toHaveLength(0);
  });

  it("reads the mailbox with known = the mailed pending requests, and not at all once none is pending", async () => {
    const r = await rig({ requests: [A, B, { id: "r3", name: "Cy", email: "cy@example.invalid", state: "approved" }] });
    await r.pass();
    expect(r.mail.reads).toEqual([["r1", "r2"]]);
    r.mail.decisions.push(ok("r1"), no("r2"), ok("r3"));
    await r.pass();
    expect(r.mail.reads[1]).toEqual(["r1", "r2"]);
    expect(r.server.posts()).toEqual(["r1:rem_ok", "r2:reject", "r1:allowlisted", "r1:approve"]);
    r.advance(31 * 60 * 1000);
    await r.pass();
    await r.pass();
    expect(r.mail.reads).toHaveLength(2); // nothing pending: no IMAP login
  });

  it("writes no friend's name or e-mail address into its log", async () => {
    const r = await rig({ requests: [A, B], decisions: [ok("r1"), no("r2")] });
    await r.pass();
    await r.pass();
    expect(r.logs.length).toBeGreaterThan(3);
    for (const line of r.logs) {
      for (const s of [A.name, A.email, B.name, B.email, "Ada", "Bo ", "example.invalid"]) expect(line).not.toContain(s);
    }
  });
});

describe("approver pass: Rem's no", () => {
  it("POSTs reject and leaves the allowlist alone", async () => {
    const r = await rig({ requests: [A], decisions: [no("r1")] });
    await r.pass();
    expect(r.server.posts()).toEqual(["r1:reject"]);
    expect(r.server.stateOf("r1")).toBe("rejected");
    expect(r.driver.calls).toEqual([]);
    r.advance(31 * 60 * 1000);
    await r.pass();
    expect(r.server.posts()).toEqual(["r1:reject"]);
  });
});

describe("approver pass: duplicate and conflicting replies", () => {
  it("two oks and a later no for one request: one rem_ok, one add, no reject, and re-read replies change nothing", async () => {
    const r = await rig({ requests: [A], decisions: [ok("r1", 1), ok("r1", 2), no("r1", 3)] });
    await r.pass();
    expect(r.server.posts()).toEqual(["r1:rem_ok", "r1:allowlisted", "r1:approve"]);
    expect(r.adds()).toBe(1);
    await r.pass();
    await r.pass();
    expect(r.server.posts()).toHaveLength(3);
    expect(r.adds()).toBe(1);
    expect(r.server.stateOf("r1")).toBe("approved");
    // Each ignored reply is logged once, not on every pass.
    expect(r.logs.filter((l) => l.includes("ignored"))).toHaveLength(2);
  });

  it("a reply the mailbox hands out once survives a failed POST and is acted on next pass", async () => {
    let failNext = true;
    const r = await rig({
      requests: [A],
      decisions: [ok("r1")],
      consume: true,
      hook: (call: Any) => {
        if (call.method === "POST" && failNext) {
          failNext = false;
          throw new Error("store down");
        }
      },
    });
    const first = await r.pass();
    expect(first.errors.join(" ")).toContain("answered 500");
    expect(r.server.stateOf("r1")).toBe("pending");
    expect(r.mail.decisions).toEqual([]); // consumed
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("approved");
    expect(r.adds()).toBe(1);
  });

  it("a sweep whose approve fails with 500 (provisioning threw) is not counted: the next pass sweeps again and approves", async () => {
    let failApprove = true;
    const r = await rig({
      requests: [{ ...A, state: "allowlisted" }],
      hook: (call: Any) => {
        if (call.method === "POST" && call.body?.action === "approve" && failApprove) {
          failApprove = false;
          throw new Error("provisioning threw");
        }
      },
    });
    const first = await r.pass(); // the first pass sweeps and finds it
    expect(first.errors.join(" ")).toContain("answered 500");
    expect(r.server.stateOf("r1")).toBe("allowlisted");
    r.advance(2 * 60 * 1000); // the next timer tick, well inside the sweep's 30 min
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("approved");
    expect(r.state().inflight).toEqual({});
  });

  it("a no then an ok: the no wins", async () => {
    const r = await rig({ requests: [A], decisions: [no("r1"), ok("r1")] });
    await r.pass();
    expect(r.server.posts()).toEqual(["r1:reject"]);
    expect(r.driver.calls).toEqual([]);
  });
});

describe("approver pass: a blocked dashboard", () => {
  it("POSTs allowlist_blocked, mails Rem once naming the page, stops allowlist calls until spotify-state.json is newer, then finishes", async () => {
    const r = await rig({ requests: [A, B], decisions: [ok("r1")], blockedPage: "the Spotify login page" });
    await r.pass();
    expect(r.server.posts()).toEqual(["r1:rem_ok", "r1:allowlist_blocked"]);
    expect(r.server.stateOf("r1")).toBe("allowlist_blocked");
    expect(r.server.rows.get("r1").note).toContain("login page");
    expect(r.mail.notices).toHaveLength(1);
    expect(r.mail.notices[0].text).toContain("the Spotify login page");
    expect(r.mail.notices[0].subject).not.toMatch(/\[LB-/); // a reply to it is no decision
    expect(r.driver.calls).toEqual(["add"]);
    expect(r.state().fence).toMatchObject({ kind: "blocked", requestId: "r1", mailed: true });

    // Rem okays a second friend while blocked: rem_ok lands, no browser, no second mail, and (lane
    // 71796) it falls back to allowlist_blocked at once, for Rem to add by hand or the retry below.
    r.mail.decisions.push(ok("r2"));
    await r.pass();
    for (let i = 0; i < 3; i++) {
      r.advance(31 * 60 * 1000);
      await r.pass();
    }
    expect(r.server.posts()).toEqual(["r1:rem_ok", "r1:allowlist_blocked", "r2:rem_ok", "r2:allowlist_blocked"]);
    expect(r.driver.calls).toEqual(["add"]);
    expect(r.mail.notices).toHaveLength(1);

    // Rem signs in again.
    r.driver.blockedPage = null;
    r.refreshSpotifyState();
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("approved");
    expect(r.server.stateOf("r2")).toBe("approved");
    expect(r.driver.entries.map((e: Any) => e.email).sort()).toEqual([A.email, B.email]);
    expect(r.adds()).toBe(3); // the blocked one, then one each
    expect(r.state().fence).toBeNull();
    expect(r.mail.notices).toHaveLength(1);
  });

  it("a block whose mail failed is mailed on the next pass", async () => {
    const r = await rig({ requests: [A], decisions: [ok("r1")], blockedPage: "a captcha" });
    const send = r.mail.sendNotice;
    let failures = 1;
    r.mail.sendNotice = async (m: Any) => {
      if (failures-- > 0) throw new Error("smtp down");
      return send(m);
    };
    const first = await r.pass();
    expect(first.errors.join(" ")).toContain("smtp down");
    expect(r.state().fence.mailed).toBe(false);
    await r.pass();
    expect(r.mail.notices).toHaveLength(1);
    expect(r.state().fence.mailed).toBe(true);
  });

  it("three unexpected driver errors in a row block the request and tell Rem", async () => {
    const r = await rig({ requests: [A], decisions: [ok("r1")] });
    r.driver.add = async () => {
      r.driver.calls.push("add");
      throw new Error("selector #add-user not found");
    };
    await r.pass();
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("rem_ok");
    expect(r.mail.notices).toHaveLength(0);
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("allowlist_blocked");
    expect(r.mail.notices).toHaveLength(1);
    expect(r.mail.notices[0].text).toContain("selector #add-user not found");
    expect(r.adds()).toBe(3);
  });
});

describe("approver pass: a full list", () => {
  const five = [1, 2, 3, 4, 5].map((n) => ({ name: `Old ${n}`, email: `old${n}@example.invalid` }));

  it("POSTs allowlist_blocked and mails Rem that the list is full; a revoked user's removal frees the seat and the request finishes", async () => {
    const r = await rig({ requests: [A], decisions: [ok("r1")], entries: five, revoked: true });
    await r.pass();
    expect(r.server.posts()).toEqual(["r1:rem_ok", "r1:allowlist_blocked"]);
    expect(r.mail.notices).toHaveLength(1);
    expect(r.mail.notices[0].text).toContain("5 of 5");
    expect(r.state().fence.kind).toBe("full");

    r.server.rows.set("old3", { id: "old3", name: "Old 3", email: "old3@example.invalid", state: "revoked", createdAt: "x" });
    r.advance(31 * 60 * 1000);
    await r.pass();
    expect(r.driver.entries.map((e: Any) => e.email)).not.toContain("old3@example.invalid");
    expect(r.driver.entries.map((e: Any) => e.email)).toContain(A.email);
    expect(r.server.stateOf("r1")).toBe("approved");
    expect(r.state().fence).toBeNull();
    expect(r.state().removed.old3).toBeTruthy();
    r.advance(31 * 60 * 1000);
    await r.pass();
    expect(r.driver.calls.filter((c: string) => c === "remove")).toHaveLength(1);
  });

  it("an approve the app refuses as full: Rem hears once, the sweep retries, and it lands once a seat frees", async () => {
    const r = await rig({ requests: [A], decisions: [ok("r1")], seatsFull: true });
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("allowlisted");
    expect(r.mail.notices).toHaveLength(1);
    expect(r.mail.notices[0].subject).toBe("Lazy Boy: no free seat, request r1");
    expect(r.mail.notices[0].subject).not.toMatch(/\[LB-/);
    for (let i = 0; i < 2; i++) {
      r.advance(31 * 60 * 1000);
      await r.pass();
    }
    expect(r.mail.notices).toHaveLength(1);
    expect(r.server.posts().filter((p: string) => p === "r1:approve")).toHaveLength(3);
    r.server.seatsFull = false;
    r.advance(31 * 60 * 1000);
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("approved");
    expect(r.adds()).toBe(1);
    expect(r.mail.notices).toHaveLength(1);
  });

  it("--unblock clears the block and makes the next pass retry", async () => {
    const r = await rig({ requests: [A], decisions: [ok("r1")], entries: five });
    await r.pass();
    expect(r.state().fence.kind).toBe("full");
    r.driver.entries.pop(); // Rem removed someone by hand
    const code = await r.approver.main(["--unblock"], { APPROVER_HOME: r.home });
    expect(code).toBe(0);
    expect(r.state().fence).toBeNull();
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("approved");
    expect(r.mail.notices).toHaveLength(1);
  });
});

describe("approver pass: a crash mid-pass, then a rerun", () => {
  const points = ["post:r1:rem_ok", "add:ada@example.invalid", "post:r1:allowlisted", "post:r1:approve"];
  for (const consume of [false, true]) {
    for (const point of points) {
      it(`crash after ${point} (replies ${consume ? "read once" : "re-readable"}): the rerun approves with one add and one mail`, async () => {
        const r = await rig({ requests: [A], consume });
        await r.pass();
        r.mail.decisions.push(ok("r1"));
        const crashed = await r.pass({ crashAfter: point });
        expect(crashed.errors.join(" ")).toContain("simulated crash");
        await r.pass();
        expect(r.server.stateOf("r1")).toBe("approved");
        expect(r.adds()).toBe(1);
        expect(r.driver.entries).toEqual([{ name: A.name, email: A.email }]);
        expect(r.mail.sent).toHaveLength(1);
        const posts = r.server.posts();
        expect(posts.filter((p: string) => p === "r1:rem_ok")).toHaveLength(1);
        expect(posts.filter((p: string) => p === "r1:approve")).toHaveLength(1);
        expect(r.state().inflight).toEqual({});
        await r.pass();
        expect(r.server.posts()).toEqual(posts);
      });
    }
  }

  it("crash after the add with state.json lost: the next sweep finds the friend already listed and does not add again", async () => {
    const r = await rig({ requests: [A] });
    await r.pass();
    r.mail.decisions.push(ok("r1"));
    await r.pass({ crashAfter: "add:ada@example.invalid" });
    fs.rmSync(r.stateFile);
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("approved");
    expect(r.adds()).toBe(1);
    expect(r.driver.calls).toContain("list");
  });

  it("crash after the approval mail went out but before state.json was saved: the request is mailed again (at least once, never zero)", async () => {
    const r = await rig({ requests: [A] });
    await r.pass({ crashAfter: "send:r1" });
    await r.pass();
    expect(r.mail.sent).toHaveLength(2);
    await r.pass();
    expect(r.mail.sent).toHaveLength(2);
  });
});

describe("approver pass: dry run", () => {
  it("POSTs nothing, mails nothing, opens no browser and writes no state, but says what it would do", async () => {
    const r = await rig({
      requests: [A, B, { id: "r3", name: "Cy", email: "cy@example.invalid", state: "rem_ok" }, { id: "r4", name: "Di", email: "di@example.invalid", state: "allowlisted" }],
      decisions: [ok("r1"), no("r2")],
    });
    const out = await r.pass({ dryRun: true });
    expect(r.server.posts()).toEqual([]);
    expect(r.mail.sent).toEqual([]);
    expect(r.mail.notices).toEqual([]);
    expect(r.driver.calls).toEqual([]);
    expect(fs.existsSync(r.stateFile)).toBe(false);
    expect(out.would).toEqual(
      expect.arrayContaining([
        "mail Rem about request r1",
        "POST rem_ok for request r1",
        "POST reject for request r2",
        "POST approve for request r4",
        "add request r3 to the allowlist, then POST allowlisted and approve",
      ]),
    );
  });
});

describe("approver: API, lock and state file", () => {
  it("sends the secret header; a wrong secret stops the pass; a 409 is a conflict, not an error", async () => {
    const r = await rig({ requests: [A] });
    const bad = r.approver.apiClient({ appUrl: r.server.url, secret: "wrong" });
    await expect(bad.list("pending")).rejects.toMatchObject({ name: "ApiError", status: 401 });
    const good = r.approver.apiClient({ appUrl: r.server.url, secret: r.server.secret });
    expect(await good.post("r1", "approve")).toMatchObject({ conflict: true });
    expect(await good.list("no_such_state")).toBeNull();
    expect(await good.post("r1", "rem_ok")).toEqual({ conflict: false, state: "rem_ok" });
  });

  it("the lock: a live holder keeps it, a dead or stale one is taken over; main exits 0 without a pass while it is held", async () => {
    const { approver } = await load();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "lb-approver-test-"));
    homes.push(home);
    const lock = path.join(home, "approver.lock");
    const now = Date.parse("2026-12-19T08:00:00.000Z");
    fs.writeFileSync(lock, JSON.stringify({ pid: 4242, at: new Date(now - 60_000).toISOString() }));
    expect(approver.acquireLock(lock, { now, pidAlive: () => true })).toBe(false);
    expect(approver.acquireLock(lock, { now, pidAlive: () => false })).toBe(true);
    fs.writeFileSync(lock, JSON.stringify({ pid: 4242, at: new Date(now - 11 * 60_000).toISOString() }));
    expect(approver.acquireLock(lock, { now, pidAlive: () => true })).toBe(true);

    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    fs.writeFileSync(path.join(home, "env"), "APP_URL=http://127.0.0.1:9\nAPPROVER_SECRET=x\n");
    expect(await approver.main([], { APPROVER_HOME: home })).toBe(0);
    expect(fs.existsSync(path.join(home, "state.json"))).toBe(false);
    expect(fs.existsSync(lock)).toBe(true);
  });

  it("an unreadable state.json is moved aside and the pass goes on", async () => {
    const r = await rig({ requests: [A] });
    fs.writeFileSync(r.stateFile, "{ not json");
    await r.pass();
    expect(r.mail.sent).toHaveLength(1);
    expect(fs.readdirSync(r.home).some((f) => f.startsWith("state.json.corrupt-"))).toBe(true);
  });

  it("main refuses to run without APP_URL and APPROVER_SECRET, naming them and not their values", async () => {
    const { approver } = await load();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "lb-approver-test-"));
    homes.push(home);
    fs.writeFileSync(path.join(home, "env"), "APP_URL=\nAPPROVER_SECRET=\nMAIL_PASS=hunter2\n");
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      expect(await approver.main([], { APPROVER_HOME: home })).toBe(2);
    } finally {
      console.error = orig;
    }
    expect(errors.join("\n")).toContain("APP_URL, APPROVER_SECRET");
    expect(errors.join("\n")).not.toContain("hunter2");
    expect(fs.existsSync(path.join(home, "approver.lock"))).toBe(false);
  });
});

describe("the fake API answers as the app's request-states.ts does", () => {
  it("same states, same table, and every state x action pair moves, repeats or is refused as nextRequestState says", async () => {
    const { fakeApi } = await load();
    const real: Any = await import("@/lib/request-states");
    expect(fakeApi.STATES).toEqual([...real.REQUEST_STATES]);
    expect(fakeApi.TRANSITIONS).toEqual(real.TRANSITIONS);
    const rows = real.REQUEST_STATES.map((s: string, i: number) => ({ id: `s${i}`, name: "N", email: `s${i}@example.invalid`, state: s }));
    for (const action of real.REQUEST_ACTIONS) {
      const server = await fakeApi.startFakeApi({ requests: rows });
      closers.push(() => server.close());
      for (const row of rows) {
        const res = await fetch(`${server.url}/api/admin/requests/${row.id}`, {
          method: "POST",
          headers: { "x-approver-secret": server.secret, "content-type": "application/json" },
          body: JSON.stringify({ action }),
        });
        const body = await res.json();
        const m = real.nextRequestState(row.state, action);
        const want = m.kind === "illegal" ? [409, row.state] : [200, m.to];
        expect([res.status, body.state], `${row.state} + ${action}`).toEqual(want);
        if (m.kind !== "illegal") expect(body.changed).toBe(m.kind === "move");
      }
    }
  });
});

describe("approver CLI against the fakes", () => {
  const run = (args: string[]) =>
    spawnSync(process.execPath, [TARGET, ...args], { encoding: "utf8", env: { ...process.env, APPROVAL_CHANNEL: "email" }, timeout: 30_000 });

  it("--fake --dry-run says what it would do and changes nothing", () => {
    const res = run(["--fake", "--dry-run"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("would POST rem_ok for request f2");
    expect(res.stdout).toContain("would add request f4 to the allowlist");
    expect(res.stdout).toContain("pass done (dry run)");
  });

  it("--fake runs the whole pass: three mails, one reject, f2 and f4 added, three approvals", () => {
    const res = run(["--fake"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("pass done: sent 3, remOk 1, rejected 1, allowlisted 2, approved 3");
  });
});
