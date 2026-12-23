// spotify-allowlist.mjs against fake-dashboard.mjs (lane 71775): list, add, remove, a full list, a
// login page, a captcha, another tab, no saved login, the state written back only after a call that
// reached the tab, and headless chromium only. Playwright's own headless chromium on 127.0.0.1;
// nothing outside this machine is contacted.
//   cd ops/zenbook-approver && npm ci && node --test
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { chromium } from "playwright";
import { LOGIN_COOKIE, startFakeDashboard } from "./fake-dashboard.mjs";
import { add, BlockedError, FullError, list, MAX_USERS, remove } from "./spotify-allowlist.mjs";

const dir = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lb-allowlist-"));
let fake;
let statePath;

/** A storageState file; with the login cookie unless `loggedIn` is false. */
function writeState(loggedIn = true) {
  const p = path.join(dir, `state-${Math.random().toString(36).slice(2)}.json`);
  const cookies = loggedIn
    ? [{ ...LOGIN_COOKIE, domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }]
    : [];
  writeFileSync(p, JSON.stringify({ cookies, origins: [] }));
  return p;
}

const opts = (extra = {}) => ({ url: fake.url, statePath, chromium, timeoutMs: 8_000, ...extra });
const people = (n) => Array.from({ length: n }, (_, i) => ({ name: `Friend ${i}`, email: `friend${i}@example.test` }));

before(async () => {
  fake = await startFakeDashboard();
});
after(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.state.users = people(2);
  fake.state.mode = "ok";
  fake.state.serverCap = MAX_USERS;
  fake.state.calls = { add: 0, remove: 0 };
  statePath = writeState();
});

describe("spotify-allowlist against the fake User Management tab", () => {
  it("list: the users on the list, e-mails in lower case", async () => {
    fake.state.users.push({ name: "Jo Q", email: "Jo@Example.TEST" });
    assert.deepEqual(await list(opts()), [...people(2), { name: "Jo Q", email: "jo@example.test" }]);
  });

  it("add: the user appears on the list; adding the same address again sends nothing", async () => {
    assert.deepEqual(await add({ name: "Jo Q", email: "jo@example.test" }, opts()), { added: true });
    assert.deepEqual(fake.state.users.at(-1), { name: "Jo Q", email: "jo@example.test" });
    assert.equal(fake.state.calls.add, 1);
    assert.deepEqual(await add({ name: "Jo Q", email: " JO@example.test " }, opts()), { added: false });
    assert.equal(fake.state.calls.add, 1);
    assert.equal(fake.state.users.length, 3);
  });

  it("add: a name or address missing is refused before anything is sent", async () => {
    await assert.rejects(add({ name: "", email: "jo@example.test" }, opts()), /full name/);
    await assert.rejects(add({ name: "Jo", email: "not-an-address" }, opts()), /not an e-mail/);
    assert.equal(fake.state.calls.add, 0);
  });

  it("remove: the row goes, through the confirmation; an address not listed is a no-op; a longer address is not matched", async () => {
    fake.state.users.push({ name: "Bo Jo", email: "bojo@example.test" });
    assert.deepEqual(await remove({ email: "jo@example.test" }, opts()), { removed: false });
    assert.equal(fake.state.calls.remove, 0);
    assert.deepEqual(await remove({ email: "FRIEND1@example.test" }, opts()), { removed: true });
    assert.deepEqual(
      fake.state.users.map((u) => u.email),
      ["friend0@example.test", "bojo@example.test"],
    );
    assert.equal(fake.state.calls.remove, 1);
  });

  it("full: five listed, add throws FullError and sends nothing", async () => {
    fake.state.users = people(MAX_USERS);
    await assert.rejects(add({ name: "Sixth", email: "sixth@example.test" }, opts()), (e) => {
      assert.ok(e instanceof FullError, String(e));
      assert.equal(e.count, MAX_USERS);
      return true;
    });
    assert.equal(fake.state.calls.add, 0);
    assert.equal(fake.state.users.length, MAX_USERS);
  });

  it("full: the dashboard's own refusal of an add is FullError too", async () => {
    fake.state.serverCap = 2;
    await assert.rejects(add({ name: "Third", email: "third@example.test" }, opts()), (e) => {
      assert.ok(e instanceof FullError, String(e));
      assert.match(e.message, /maximum number of users/);
      return true;
    });
    assert.equal(fake.state.users.length, 2);
  });

  it("a login page: BlockedError naming it, nothing added, the state file untouched", async () => {
    statePath = writeState(false);
    const before = readFileSync(statePath, "utf8");
    await assert.rejects(add({ name: "Jo", email: "jo@example.test" }, opts()), (e) => {
      assert.ok(e instanceof BlockedError, String(e));
      assert.match(e.message, /Log in to Spotify at 127\.0\.0\.1:\d+\/login/);
      return true;
    });
    assert.equal(fake.state.calls.add, 0);
    assert.equal(readFileSync(statePath, "utf8"), before);
  });

  it("a captcha or verification page where the list should be: BlockedError naming it", async () => {
    fake.state.mode = "captcha";
    await assert.rejects(list(opts()), (e) => e instanceof BlockedError && /Verify you are human/.test(e.message));
    await assert.rejects(remove({ email: "friend0@example.test" }, opts()), BlockedError);
    assert.equal(fake.state.calls.remove, 0);
  });

  it("another tab of the app: BlockedError naming its path", async () => {
    fake.state.mode = "otherTab";
    await assert.rejects(list(opts()), (e) => e instanceof BlockedError && /\/dashboard\/testapp\/settings/.test(e.message));
  });

  it("no saved login: BlockedError before a browser starts", async () => {
    let launched = false;
    const spy = { launch: async (o) => ((launched = true), chromium.launch(o)) };
    await assert.rejects(list(opts({ statePath: path.join(dir, "missing.json"), chromium: spy })), BlockedError);
    assert.equal(launched, false);
  });

  it("writes the refreshed cookies back after a call that reached the tab", async () => {
    await list(opts());
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    assert.ok(saved.cookies.some((c) => c.name === "sp_rt"), JSON.stringify(saved.cookies.map((c) => c.name)));
    assert.ok(saved.cookies.some((c) => c.name === LOGIN_COOKIE.name));
    assert.equal(await list(opts({ saveState: false })).then(() => JSON.parse(readFileSync(statePath, "utf8")).cookies.length), saved.cookies.length);
  });

  it("launches headless and never names a channel (no Google Chrome)", async () => {
    const seen = [];
    const spy = { launch: async (o) => (seen.push(o), chromium.launch(o)) };
    await list(opts({ chromium: spy, headless: false, channel: "chrome" }));
    assert.deepEqual(seen, [{ headless: true }]);
  });
});
