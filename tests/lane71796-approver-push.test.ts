// Lane 71796 (lane 71780's section 7: L1, L2, L5, A7; the brief's selector gate): the Zenbook side
// of the push channel against fakes. approver.mjs under APPROVAL_CHANNEL push never reads the
// pending list or opens mail, lists before each add, and falls back to Rem's own add (rem_ok ->
// allowlist_blocked) whenever the robot cannot add: a block, ALLOWLIST_MODE manual, or no
// --verified yet. notify.sh pushes a count with no name, on a rise and once a day; on-ping.sh reads
// the tick's reply and starts the approver only for robot work under robot mode.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const DIR = path.resolve(__dirname, "../ops/zenbook-approver");
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

const homes: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (homes.length) fs.rmSync(homes.pop()!, { recursive: true, force: true });
});
const newHome = () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "lb-71796-"));
  homes.push(h);
  return h;
};

const A = { id: "r1", name: "Ada Friend", email: "ada@example.invalid", state: "rem_ok" };
const B = { id: "r2", name: "Bo Friend", email: "bo@example.invalid", state: "pending" };

async function rig(o: { requests: Any[]; blockedPage?: string | null; mode?: string; listVerified?: boolean }) {
  const approver = await import(/* @vite-ignore */ path.join(DIR, "approver.mjs"));
  const { startFakeApi } = await import(/* @vite-ignore */ path.join(DIR, "fakes/api.mjs"));
  const { createFakeDriver } = await import(/* @vite-ignore */ path.join(DIR, "fakes/spotify-allowlist.mjs"));
  const server = await startFakeApi({ requests: o.requests.map((r) => ({ ...r })), channel: "push" });
  closers.push(() => server.close());
  const driver = createFakeDriver({ blockedPage: o.blockedPage ?? null });
  const home = newHome();
  const stateFile = path.join(home, "state.json");
  const pushes: string[] = [];
  const logs: string[] = [];
  const mail = new Proxy({}, { get: () => () => Promise.reject(new Error("mail opened under push")) });
  const pass = async () => {
    const state = approver.loadState(stateFile);
    return approver.runPass({
      api: approver.apiClient({ appUrl: server.url, secret: server.secret }),
      mail,
      driver,
      state,
      persist: () => approver.saveState(stateFile, state),
      spotifyStateMtimeMs: () => null,
      log: (l: string, m: string) => logs.push(`${l}: ${m}`),
      mode: o.mode ?? "robot",
      listVerified: o.listVerified ?? true,
      notify: async (t: string) => {
        pushes.push(t);
      },
    });
  };
  return { server, driver, pass, pushes, logs };
}

describe("approver.mjs, push channel (the default)", () => {
  it("never lists pending or opens mail; a rem_ok request is listed, added, listed again by the driver, then allowlisted and approved", async () => {
    const r = await rig({ requests: [A, B] });
    const out = await r.pass();
    expect(out.errors).toEqual([]);
    expect(r.server.calls.filter((c: Any) => c.method === "GET").map((c: Any) => c.state)).not.toContain("pending");
    expect(r.server.posts()).toEqual(["r1:allowlisted", "r1:approve"]);
    expect(r.driver.calls).toEqual(["list", "add"]);
    expect(r.server.stateOf("r2")).toBe("pending");
    expect(r.pushes).toEqual([]);
  });

  it("a block: allowlist_blocked, one push naming no one, and a later rem_ok falls back at once without a browser", async () => {
    const r = await rig({ requests: [A], blockedPage: "the Spotify login page" });
    await r.pass();
    expect(r.server.stateOf("r1")).toBe("allowlist_blocked");
    expect(r.pushes).toHaveLength(1);
    expect(r.pushes[0]).toMatch(/add them by hand/i);
    for (const p of r.pushes) expect(p).not.toMatch(/Ada|ada@/);
    r.server.rows.set("r3", { id: "r3", name: "Cy", email: "cy@example.invalid", state: "rem_ok", createdAt: 1 });
    const calls = r.driver.calls.length;
    await r.pass();
    expect(r.server.stateOf("r3")).toBe("allowlist_blocked");
    expect(r.driver.calls.length).toBe(calls);
    expect(r.pushes).toHaveLength(1);
    expect(r.logs.join("\n")).not.toMatch(/ada@|cy@|Ada Friend/);
  });

  it("not verified yet (no --verified): no driver call at all, rem_ok falls back to Rem's add", async () => {
    const r = await rig({ requests: [A], listVerified: false });
    await r.pass();
    expect(r.driver.calls).toEqual([]);
    expect(r.server.stateOf("r1")).toBe("allowlist_blocked");
    expect(r.server.rows.get("r1").note).toMatch(/not verified/);
  });

  it("ALLOWLIST_MODE manual: no driver call, rem_ok falls back", async () => {
    const r = await rig({ requests: [A], mode: "manual" });
    await r.pass();
    expect(r.driver.calls).toEqual([]);
    expect(r.server.stateOf("r1")).toBe("allowlist_blocked");
  });
});

// ── notify.sh and on-ping.sh, against a local ntfy stand-in ─────────────────────────────────────

async function ntfy() {
  const got: { path: string; body: string; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    got.push({ path: req.url ?? "", body, headers: req.headers });
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => server.close(() => r())));
  return { url: `http://127.0.0.1:${(server.address() as Any).port}`, got };
}

const TOPIC = "lazyboy-test-topic-0123";
function zenHome(env = "APP_URL=https://lazy.example\n") {
  const h = newHome();
  fs.writeFileSync(path.join(h, "ntfy_topic"), `${TOPIC}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(h, "env"), env, { mode: 0o600 });
  return h;
}
// Async: the ntfy stand-in answers from this same event loop.
const sh = (script: string, args: string[], env: Record<string, string>) =>
  new Promise<{ status: number | null }>((resolve) => {
    const p = spawn("bash", [path.join(DIR, script), ...args], { env: { ...process.env, ...env }, stdio: "ignore" });
    p.on("close", (status) => resolve({ status }));
  });

describe("notify.sh", () => {
  it("count: posts on a rise, not on the same count, again after a day, and resets at zero; the push names no one and opens /admin/requests", async () => {
    const n = await ntfy();
    const home = zenHome();
    const env = (now: number) => ({ APPROVER_HOME: home, NTFY_URL: n.url, NOW: String(now) });
    const t0 = 1_800_000_000;
    expect((await sh("notify.sh", ["count", "1"], env(t0))).status).toBe(0);
    expect((await sh("notify.sh", ["count", "1"], env(t0 + 120))).status).toBe(0);
    expect((await sh("notify.sh", ["count", "2"], env(t0 + 240))).status).toBe(0);
    expect((await sh("notify.sh", ["count", "1"], env(t0 + 360))).status).toBe(0);
    expect(n.got.map((g) => g.body)).toEqual(["Lazy Boy: 1 request to join", "Lazy Boy: 2 requests to join"]);
    expect((await sh("notify.sh", ["count", "1"], env(t0 + 240 + 86_400))).status).toBe(0);
    expect(n.got).toHaveLength(3);
    expect((await sh("notify.sh", ["count", "0"], env(t0 + 90_000))).status).toBe(0);
    expect((await sh("notify.sh", ["count", "1"], env(t0 + 90_120))).status).toBe(0);
    expect(n.got).toHaveLength(4);
    for (const g of n.got) {
      expect(g.path).toBe(`/${TOPIC}`);
      expect(g.headers.click).toBe("https://lazy.example/admin/requests");
    }
    expect((fs.statSync(path.join(home, "notify.state")).mode & 0o777).toString(8)).toBe("600");
  });

  it("no topic file: nothing sent, exit 0; a malformed topic: exit 1, nothing sent; say posts its text", async () => {
    const n = await ntfy();
    const bare = newHome();
    expect((await sh("notify.sh", ["count", "3"], { APPROVER_HOME: bare, NTFY_URL: n.url })).status).toBe(0);
    fs.writeFileSync(path.join(bare, "ntfy_topic"), "short");
    expect((await sh("notify.sh", ["count", "3"], { APPROVER_HOME: bare, NTFY_URL: n.url })).status).toBe(1);
    expect(n.got).toHaveLength(0);
    const home = zenHome();
    expect((await sh("notify.sh", ["say", "Lazy Boy: hello"], { APPROVER_HOME: home, NTFY_URL: n.url })).status).toBe(0);
    expect(n.got.map((g) => g.body)).toEqual(["Lazy Boy: hello"]);
  });
});

describe("on-ping.sh", () => {
  const starter = (home: string) => {
    const f = path.join(home, "start.sh");
    fs.writeFileSync(f, `#!/usr/bin/env bash\necho started >> "${home}/started"\n`, { mode: 0o700 });
    return f;
  };
  const started = (home: string) => (fs.existsSync(path.join(home, "started")) ? fs.readFileSync(path.join(home, "started"), "utf8").trim().split("\n").length : 0);

  it("join -> one push; robot under robot mode (the default) -> one approver start; neither key -> nothing", async () => {
    const n = await ntfy();
    const home = zenHome();
    const env = { APPROVER_HOME: home, NTFY_URL: n.url, START_APPROVER: starter(home) };
    expect((await sh("on-ping.sh", ['{"ok":true,"steps":[],"join":2,"robot":1}'], env)).status).toBe(0);
    expect(n.got.map((g) => g.body)).toEqual(["Lazy Boy: 2 requests to join"]);
    expect(started(home)).toBe(1);
    expect((await sh("on-ping.sh", ['{"ok":true,"steps":[]}'], env)).status).toBe(0);
    expect(started(home)).toBe(1);
    expect(n.got).toHaveLength(1);
  });

  it("ALLOWLIST_MODE=manual: the push still goes, the approver never starts", async () => {
    const n = await ntfy();
    const home = zenHome("APP_URL=https://lazy.example\nALLOWLIST_MODE=manual\n");
    const env = { APPROVER_HOME: home, NTFY_URL: n.url, START_APPROVER: starter(home) };
    expect((await sh("on-ping.sh", ['{"ok":true,"join":1,"robot":3}'], env)).status).toBe(0);
    expect(n.got).toHaveLength(1);
    expect(started(home)).toBe(0);
  });
});

describe("the dashboard session stays out of backups (lane 71780 section 6)", () => {
  it("backup.py names no path under ~/lazyboy-approver, so spotify-state.json is never copied", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../ops/zenbook-backup/backup.py"), "utf8");
    expect(src).not.toMatch(/lazyboy-approver|spotify-state/);
  });
});

describe("the CLI", () => {
  const run = (args: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, [path.join(DIR, "approver.mjs"), ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 30_000 });

  it("--verified writes allowlist-verified at mode 600", () => {
    const home = newHome();
    expect(run(["--verified"], { APPROVER_HOME: home }).status).toBe(0);
    expect((fs.statSync(path.join(home, "allowlist-verified")).mode & 0o777).toString(8)).toBe("600");
  });

  it("--fake under the push channel: no mail, the fake requests in rem_ok and allowlisted finished", () => {
    const res = run(["--fake"], { APPROVAL_CHANNEL: "" });
    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain("sent");
    expect(res.stdout).toContain("pass done: allowlisted 1, approved 2");
  });
});
