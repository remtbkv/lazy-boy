#!/usr/bin/env node
// The Zenbook's approver: one pass over the friends' join requests per run, under a lock file.
// [Lane 71796: no timer of its own any more. ~/lazyboy-cron/ping.sh hands the tick's reply to
// on-ping.sh, which starts lazyboy-approver.service when the reply counts robot work. Under the
// default push channel the mail steps below do not run; see runPass.] (README.md here).
//
//   pending, no approval mail sent yet   -> mail Rem once (mail.mjs sendApprovalRequest), the
//                                           messageId kept in ~/lazyboy-approver/state.json
//   Rem's reply "ok" to a pending request -> POST rem_ok, add to Spotify's User Management
//                                           (spotify-allowlist.mjs), POST allowlisted, POST approve
//   Rem's reply "no"                      -> POST reject
//   BlockedError / FullError from the add -> POST allowlist_blocked, one mail to Rem saying what
//                                           blocked, and no more allowlist calls until the block
//                                           clears (a newer spotify-state.json, a removal that
//                                           frees a seat, or `approver.mjs --unblock`)
//   a request the API lists as revoked    -> remove from User Management (once the API lists them)
//
// The app's request states are the truth; state.json only remembers what this side did (mails
// sent, the step an add reached, the block). A pass that dies anywhere is finished by the next
// one: requests in rem_ok or allowlisted are driven forward, and an add that may have happened
// is checked against the allowlist before it is tried again.
//
// Logs name request ids only, never a name, an e-mail address or a secret.
//
//   node approver.mjs              one pass
//   node approver.mjs --dry-run    print what a pass would do: reads the API and the mailbox, sends
//                                  nothing, POSTs nothing, opens no browser, writes no state
//   node approver.mjs --fake       the same pass against fakes/ (an in-process API, mailbox and
//                                  allowlist) in a throwaway home; combine with --dry-run
//   node approver.mjs --unblock    clear a block so the next pass retries the allowlist
//
// Config: ~/lazyboy-approver/env (APP_URL, APPROVER_SECRET here; mail.mjs reads its own keys).
// APPROVER_HOME overrides ~/lazyboy-approver.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Written by `--verified` once Rem has seen `--list` return his list (lane 71796, the selector gate). */
export const VERIFIED_FILE = "allowlist-verified";

export const SWEEP_MS = 30 * 60 * 1000; // rem_ok / allowlisted / allowlist_blocked / revoked re-read
export const LOCK_STALE_MS = 10 * 60 * 1000; // the unit's TimeoutStartSec is 5 min
export const DRIVER_FAILS_TO_BLOCK = 3; // unexpected driver errors in a row before Rem is told
export const PRUNE_MS = 90 * 24 * 3600 * 1000;
export const API_TIMEOUT_MS = 15000;

export function approverHome(env = process.env) {
  return env.APPROVER_HOME || path.join(os.homedir(), "lazyboy-approver");
}

// KEY=VALUE lines; blank lines and # comments skipped; one pair of surrounding quotes stripped.
export function readEnvFile(file) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return out;
    throw e;
  }
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

// The app's admin API (lane 71775). list() answers null for a state the API does not know (400 or
// 404), so a state added later (revoked) is skipped by an older deployment instead of failing.
export function apiClient({ appUrl, secret, fetchImpl = globalThis.fetch, timeoutMs = API_TIMEOUT_MS }) {
  const base = appUrl.replace(/\/+$/, "");
  const call = async (method, url, body) => {
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          "x-approver-secret": secret,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new ApiError(`${method} ${new URL(url).pathname} failed: ${e.name}`, 0);
    }
    let parsed = null;
    const text = await res.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    return { status: res.status, body: parsed };
  };
  return {
    async list(state) {
      const url = `${base}/api/admin/requests?state=${encodeURIComponent(state)}`;
      const { status, body } = await call("GET", url);
      if (status === 400 || status === 404) return null;
      if (status !== 200 || !Array.isArray(body)) {
        throw new ApiError(`GET requests?state=${state} answered ${status}`, status);
      }
      return body;
    },
    async post(id, action, note) {
      const url = `${base}/api/admin/requests/${encodeURIComponent(String(id))}`;
      const { status, body } = await call("POST", url, note ? { action, note } : { action });
      if (status === 409) return { conflict: true, body };
      if (status !== 200) throw new ApiError(`POST ${action} for request ${id} answered ${status}`, status);
      const state = typeof body === "string" ? body : body?.state;
      return { conflict: false, state };
    },
  };
}

// One pass at a time: an O_EXCL lock file holding the holder's pid. A lock whose pid is gone, or
// older than LOCK_STALE_MS, is taken over.
export function acquireLock(file, { now = Date.now(), pidAlive = defaultPidAlive } = {}) {
  const body = JSON.stringify({ pid: process.pid, at: new Date(now).toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, body, { flag: "wx", mode: 0o600 });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    let held = null;
    try {
      held = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      held = null;
    }
    const age = held?.at ? now - Date.parse(held.at) : Infinity;
    const stale = !held || !(age < LOCK_STALE_MS) || !pidAlive(held.pid);
    if (!stale) return false;
    fs.rmSync(file, { force: true });
  }
  return false;
}

export function releaseLock(file) {
  try {
    const held = JSON.parse(fs.readFileSync(file, "utf8"));
    if (held.pid === process.pid) fs.rmSync(file, { force: true });
  } catch {
    // gone already
  }
}

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // signal 0: an existence check, nothing is delivered
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export function emptyState() {
  return { sent: {}, inflight: {}, replies: {}, decided: {}, seen: {}, driverFails: {}, removed: {}, appFullMailed: {}, fence: null, lastSweepAt: null };
}

// An unreadable state.json is moved aside (state.json.corrupt-<ms>) and the pass starts fresh: at
// worst Rem gets a second approval mail for a request still pending, which is better than a
// stalled approver nobody sees.
export function loadState(file, log = () => {}) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return emptyState();
    throw e;
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return { ...emptyState(), ...parsed };
  } catch {
    const aside = `${file}.corrupt-${Date.now()}`;
    fs.renameSync(file, aside);
    log("error", `state.json unreadable, moved to ${path.basename(aside)}; starting fresh`);
    return emptyState();
  }
}

export function saveState(file, state) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(state, null, 1));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function pruneState(state, nowMs) {
  for (const key of ["sent", "replies", "decided", "seen", "removed"]) {
    for (const [k, v] of Object.entries(state[key] ?? {})) {
      const at = Date.parse(v?.at ?? v);
      if (Number.isFinite(at) && nowMs - at > PRUNE_MS) delete state[key][k];
    }
  }
}

const sameEmail = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

function errorKind(e) {
  if (e?.name === "FullError") return "full";
  if (e?.name === "BlockedError") return "blocked";
  return "error";
}

export function blockNotice(fence, row) {
  const who = row ? `request ${row.id} (${row.name}, ${row.email})` : `request ${fence.requestId}`;
  const lines = [
    `The approver could not add ${who} to the Spotify app's User Management.`,
    "",
    `What it saw: ${fence.reason}`,
    "",
  ];
  if (fence.kind === "full") {
    lines.push(
      "The list holds 5 of 5 users. Remove one in the dashboard's User Management, then run on the Zenbook:",
      "  node ~/lazyboy-approver/app/approver.mjs --unblock",
    );
  } else {
    lines.push(
      "Spotify's dashboard needs you (a login, a captcha or a verification). Sign in again and save a fresh",
      "~/lazyboy-approver/spotify-state.json on the Zenbook; the approver retries by itself once that file is",
      "newer than this block. Or run on the Zenbook:",
      "  node ~/lazyboy-approver/app/approver.mjs --unblock",
    );
  }
  lines.push(
    "",
    "Until then the approver adds nobody to the allowlist. It still mails you new requests and records your replies.",
  );
  return { subject: `Lazy Boy: allowlist blocked, request ${fence.requestId}`, text: lines.join("\n") };
}

export function appFullNotice(row) {
  return {
    subject: `Lazy Boy: no free seat, request ${row.id}`,
    text: [
      `Request ${row.id} (${row.name}, ${row.email}) is on the Spotify app's User Management list, but the app`,
      "refused to approve it: every seat is held. Free a seat in the app; the approver retries the approval",
      "every 30 minutes and the friend's /join shows Connect once it lands.",
    ].join("\n"),
  };
}

// One pass. ctx: api (apiClient), mail ({sendApprovalRequest, readDecisions, sendNotice}), driver
// ({list, add, remove}), state (loadState), persist() (saves state), spotifyStateMtimeMs() (or null),
// log(level, msg), dryRun, now(). Returns what it did; errors are collected, not thrown, except a
// failed read of the pending list, which ends the pass.
//
// Lane 71796 (lane 71780's section 7; Rem, Dec 19, 2:43 AM): three more fields.
//   channel       "push" (the default): Rem decides on the app's /admin/requests, so steps 1 and 2
//                 (his approval mails and replies) do not run, the pending list is never read, and
//                 a block or a full app reaches him as notify(text), a push with no name or e-mail.
//                 "email": lane 71777's mail channel, as before.
//   mode          "robot" (the default) or "manual". Manual adds nobody: every rem_ok request falls
//                 back to allowlist_blocked, which Rem finishes with "Added" on /admin/requests.
//   listVerified  false until Rem has seen one list() with the saved login return his list (the
//                 dashboard selectors are unchecked guesses, lane 71775): no driver call, and rem_ok
//                 requests fall back as under manual.
// While the robot cannot add (a block, manual, unverified), each rem_ok request is moved to
// allowlist_blocked at once, so the admin page shows it as Rem's to add by hand.
export async function runPass(ctx) {
  const { api, mail, driver, state, log, dryRun = false } = ctx;
  const channel = ctx.channel ?? "push";
  const mode = ctx.mode ?? "robot";
  const listVerified = ctx.listVerified ?? false;
  const notify = ctx.notify ?? (async () => {});
  const now = ctx.now ?? (() => Date.now());
  const persist = dryRun ? () => {} : ctx.persist;
  const at = () => new Date(now()).toISOString();
  const out = { sent: [], remOk: [], rejected: [], allowlisted: [], approved: [], blocked: [], removed: [], ignored: [], errors: [], would: [] };
  const would = (msg) => {
    out.would.push(msg);
    log("info", `dry run: would ${msg}`);
  };
  const fail = (what, e) => {
    out.errors.push(`${what}: ${e?.message ?? e}`);
    log("error", `${what}: ${e?.name ?? "Error"}: ${e?.message ?? e}`);
  };
  for (const [k, v] of Object.entries(emptyState())) if (state[k] === undefined) state[k] = v;

  // The block clears by itself once spotify-state.json is newer than it (Rem signed in again).
  let fenceCleared = false;
  if (state.fence) {
    const mtime = ctx.spotifyStateMtimeMs?.() ?? null;
    if (mtime !== null && mtime > Date.parse(state.fence.at)) {
      if (dryRun) would(`clear the block (spotify-state.json is newer than it)`);
      else {
        log("info", `block cleared: spotify-state.json is newer than it`);
        state.fence = null;
        fenceCleared = true;
        persist();
      }
    }
  }
  // Why the robot adds nobody this pass (null: it may).
  const robotOff = mode !== "robot" ? "ALLOWLIST_MODE is manual" : !listVerified ? "the dashboard selectors are not verified yet" : null;
  let driverStopped = Boolean(state.fence) || robotOff !== null;

  const setFence = async (kind, reason, row) => {
    driverStopped = true;
    state.fence = { kind, reason, at: at(), requestId: String(row.id), mailed: false };
    persist();
    await mailFence(row);
  };
  const mailFence = async (row) => {
    if (!state.fence || state.fence.mailed) return;
    if (channel !== "email") {
      // The push names no one: the admin page holds the request.
      const text =
        state.fence.kind === "full"
          ? "Lazy Boy: Spotify's user list is full. Remove someone in User Management, then add them by hand."
          : "Lazy Boy: Spotify asked for a sign-in, so the robot stopped. Add them by hand.";
      try {
        await notify(text);
        state.fence.mailed = true;
        persist();
      } catch (e) {
        fail("block push", e);
      }
      return;
    }
    if (typeof mail.sendNotice !== "function") {
      fail("block mail", new Error("mail.mjs has no sendNotice; Rem not told"));
      return;
    }
    try {
      await mail.sendNotice(blockNotice(state.fence, row));
      state.fence.mailed = true;
      persist();
    } catch (e) {
      fail("block mail", e);
    }
  };

  // 1. pending requests: one approval mail each (the e-mail channel only; under push the secret
  // cannot list them, A2).
  const pending = channel === "email" ? await api.list("pending") : [];
  if (pending === null) throw new ApiError("the API does not know state pending", 400);
  const pendingById = new Map(pending.map((r) => [String(r.id), r]));
  for (const r of pending) {
    const id = String(r.id);
    if (state.sent[id]) continue;
    if (dryRun) {
      would(`mail Rem about request ${id}`);
      continue;
    }
    try {
      const { messageId } = await mail.sendApprovalRequest({ id: r.id, name: r.name, email: r.email });
      state.sent[id] = { messageId: messageId ?? null, at: at() };
      persist();
      out.sent.push(id);
      log("info", `mailed Rem about request ${id}`);
    } catch (e) {
      fail(`approval mail for request ${id}`, e);
    }
  }

  // A block whose mail failed last time is mailed again (the row may be gone from pending; the
  // notice then names the id only).
  if (state.fence && !state.fence.mailed && !dryRun) await mailFence(null);

  // 2. Rem's decisions. Each reply read is kept in state.replies until it is acted on or ignored
  // (then state.seen), so a POST that fails is retried even if the mailbox hands a reply out once.
  // Only a request still pending is acted on: a reply read again, a second reply, or "no" after
  // "ok" changes nothing; the first one wins. readDecisions gets `known` = the pending requests
  // mailed so far (step 1 has just mailed any new one; a dry run counts those it would mail), as
  // lane 71777 asks, and the mailbox is not opened at all while that is empty.
  const known = [...pendingById.keys()].filter((id) => state.sent[id] || dryRun);
  let decisions = [];
  if (known.length) {
    try {
      decisions = await mail.readDecisions({ known });
    } catch (e) {
      fail("reading decisions", e);
    }
  }
  for (const d of decisions) {
    const key = d.messageId ?? `${d.id}:${d.decision}`;
    if (state.seen[key] || state.replies[key]) continue;
    state.replies[key] = { id: String(d.id), decision: d.decision, messageId: d.messageId ?? null, at: at() };
  }
  if (decisions.length) persist();
  const decidedNow = new Set();
  const settle = (key) => {
    if (dryRun) return;
    delete state.replies[key];
    state.seen[key] = { at: at() };
    persist();
  };
  for (const [key, d] of Object.entries(state.replies)) {
    const id = d.id;
    const req = pendingById.get(id);
    if (!req || decidedNow.has(id) || (d.decision !== "ok" && d.decision !== "no")) {
      log("info", `decision ${d.decision} for request ${id} ignored: ${!req ? "not pending" : decidedNow.has(id) ? "a later reply" : "not ok or no"}`);
      out.ignored.push(id);
      settle(key);
      continue;
    }
    decidedNow.add(id);
    const action = d.decision === "ok" ? "rem_ok" : "reject";
    if (dryRun) {
      would(`POST ${action} for request ${id}`);
      if (action === "rem_ok") would(`add request ${id} to the allowlist, then POST allowlisted and approve`);
      continue;
    }
    try {
      // Before the POST: if the pass dies right after it, the next pass still re-reads rem_ok.
      if (action === "rem_ok") {
        state.inflight[id] = { step: "rem_ok", at: at() };
        persist();
      }
      const r = await api.post(id, action);
      state.decided[id] = { decision: d.decision, messageId: d.messageId, at: at() };
      settle(key);
      if (r.conflict) {
        log("info", `POST ${action} for request ${id} refused (409); left to the next sweep`);
        continue;
      }
      log("info", `request ${id}: ${action}`);
      (action === "rem_ok" ? out.remOk : out.rejected).push(id);
    } catch (e) {
      fail(`POST ${action} for request ${id}`, e);
    }
  }

  // 3. Drive rem_ok and allowlisted requests forward: every pass while something in flight can
  // move (under a block only an add that already happened can), and every SWEEP_MS regardless
  // (a lost state.json, a crash before inflight was written).
  const sweepDue = !state.lastSweepAt || now() - Date.parse(state.lastSweepAt) >= SWEEP_MS;
  const inflightIds = Object.keys(state.inflight);
  const canMove = inflightIds.some((id) => !state.fence || state.inflight[id].step === "added");
  // Under push, ping.sh starts a pass only when the tick's reply counts robot work, so each pass
  // advances; a rem_ok decided this pass while the robot cannot add falls back at once.
  if (channel === "push" || sweepDue || fenceCleared || canMove || (driverStopped && out.remOk.length > 0)) {
    const seenIds = new Set();
    try {
      const allowlisted = (await api.list("allowlisted")) ?? [];
      for (const row of allowlisted) {
        seenIds.add(String(row.id));
        await approve(row);
      }
      // Before the adds, so a seat a removal frees is used in the same pass.
      if (sweepDue) await removeRevoked();
      const remOk = (await api.list("rem_ok")) ?? [];
      for (const row of remOk) {
        seenIds.add(String(row.id));
        await allowlistThenApprove(row);
      }
      if ((sweepDue || fenceCleared) && !driverStopped) {
        const blocked = (await api.list("allowlist_blocked")) ?? [];
        for (const row of blocked) {
          seenIds.add(String(row.id));
          await allowlistThenApprove(row);
        }
      }
      // In flight here but in neither list: still pending (the POST never landed), approved,
      // rejected or gone. Pending ones come back through their decision.
      if (!dryRun) {
        for (const id of inflightIds) if (!seenIds.has(id) && state.inflight[id]) delete state.inflight[id];
      }
      if (sweepDue && !dryRun) state.lastSweepAt = at();
      persist();
    } catch (e) {
      fail("advancing requests", e);
    }
  }

  if (!dryRun) {
    pruneState(state, now());
    persist();
  }
  return out;

  async function approve(row) {
    const id = String(row.id);
    if (dryRun) {
      would(`POST approve for request ${id}`);
      return;
    }
    const r = await api.post(id, "approve");
    if (r.conflict && r.body?.error === "full") {
      // On Spotify's list, but the app holds no free seat: the sweep retries the approve; Rem
      // hears once per request.
      log("info", `POST approve for request ${id} refused: the app is full`);
      if (!state.appFullMailed[id] && typeof mail.sendNotice === "function") {
        try {
          await mail.sendNotice(appFullNotice(row));
          state.appFullMailed[id] = { at: at() };
        } catch (e) {
          fail(`app-full mail for request ${id}`, e);
        }
      }
    } else if (r.conflict) log("info", `POST approve for request ${id} refused (409)`);
    else {
      out.approved.push(id);
      log("info", `request ${id}: approved`);
      delete state.appFullMailed[id];
    }
    delete state.inflight[id];
    delete state.driverFails[id];
    persist();
  }

  async function allowlistThenApprove(row) {
    const id = String(row.id);
    if (driverStopped) {
      // The robot cannot add: Rem's own add is the fallback (lane 71796). An add that already
      // happened (inflight "added") is left for its allowlisted POST.
      if (row.state === "rem_ok" && state.inflight[id]?.step !== "added") await fallBack(row);
      return;
    }
    if (dryRun) {
      would(`add request ${id} to the allowlist, then POST allowlisted and approve`);
      return;
    }
    try {
      // Only a request this side has just moved to rem_ok is known never to have been added; any
      // other (an add that died midway, a sweep's find, a blocked retry) is looked up first.
      const fresh = state.inflight[id]?.step === "rem_ok";
      let present = false;
      if (!fresh) present = (await driver.list()).some((e) => sameEmail(e.email, row.email));
      if (!present) {
        state.inflight[id] = { step: "adding", at: at() };
        persist();
        await driver.add({ name: row.name, email: row.email });
        log("info", `request ${id}: added to the allowlist`);
      }
    } catch (e) {
      const kind = errorKind(e);
      driverStopped = true;
      if (kind === "error") {
        const fails = (state.driverFails[id] ?? 0) + 1;
        state.driverFails[id] = fails;
        persist();
        fail(`allowlist add for request ${id} (${fails} of ${DRIVER_FAILS_TO_BLOCK})`, e);
        if (fails < DRIVER_FAILS_TO_BLOCK) return;
      } else {
        fail(`allowlist add for request ${id}`, e);
      }
      const reason = `${e?.name ?? "Error"}: ${e?.message ?? e}`;
      try {
        const r = await api.post(id, "allowlist_blocked", reason);
        if (r.conflict) log("info", `POST allowlist_blocked for request ${id} refused (409)`);
      } catch (e2) {
        fail(`POST allowlist_blocked for request ${id}`, e2);
      }
      delete state.inflight[id];
      delete state.driverFails[id];
      out.blocked.push(id);
      await setFence(kind, reason, row);
      return;
    }
    state.inflight[id] = { step: "added", at: at() };
    delete state.driverFails[id];
    persist();
    const r = await api.post(id, "allowlisted");
    if (r.conflict) {
      log("info", `POST allowlisted for request ${id} refused (409); left to the next sweep`);
      return;
    }
    out.allowlisted.push(id);
    await approve(row);
  }

  async function fallBack(row) {
    const id = String(row.id);
    const reason = robotOff ?? `the robot is stopped: ${state.fence?.reason ?? "blocked"}`;
    if (dryRun) {
      would(`POST allowlist_blocked for request ${id} (${reason}), for Rem to add by hand`);
      return;
    }
    try {
      const r = await api.post(id, "allowlist_blocked", reason);
      if (r.conflict) log("info", `POST allowlist_blocked for request ${id} refused (409)`);
      else {
        out.blocked.push(id);
        log("info", `request ${id}: left for Rem to add by hand (${reason})`);
      }
    } catch (e) {
      fail(`POST allowlist_blocked for request ${id}`, e);
    }
    delete state.inflight[id];
    persist();
  }

  async function removeRevoked() {
    if (robotOff) return; // manual or unverified: no driver call at all
    const revoked = await api.list("revoked");
    if (revoked === null) return; // this deployment's API has no revoked state yet
    for (const row of revoked) {
      const id = String(row.id);
      if (state.removed[id]) continue;
      // A full list does not stop a removal; a login or captcha page does.
      if (state.fence && state.fence.kind !== "full") return;
      if (dryRun) {
        would(`remove request ${id} from the allowlist`);
        continue;
      }
      try {
        await driver.remove({ email: row.email });
      } catch (e) {
        fail(`allowlist remove for request ${id}`, e);
        return;
      }
      state.removed[id] = { at: at() };
      out.removed.push(id);
      log("info", `request ${id}: removed from the allowlist`);
      if (state.fence?.kind === "full") {
        log("info", "block cleared: a removal freed a seat");
        state.fence = null;
        driverStopped = false;
      }
      persist();
    }
  }
}

function logLine(level, msg) {
  (level === "error" ? console.error : console.log)(`${level}: ${msg}`);
}

function mtimeOrNull(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const dryRun = argv.includes("--dry-run");
  const fake = argv.includes("--fake");
  const unblock = argv.includes("--unblock");
  const listOnly = argv.includes("--list");
  const verified = argv.includes("--verified");
  const unknown = argv.filter((a) => !["--dry-run", "--fake", "--unblock", "--list", "--verified"].includes(a));
  if (unknown.length) {
    logLine("error", `unknown argument ${unknown[0]}; use --dry-run, --fake, --unblock, --list or --verified`);
    return 2;
  }
  // Lane 71796, the selector gate: the robot adds nobody until Rem has run --list with the saved
  // login, seen his own User Management list, and run --verified.
  if (listOnly || verified) {
    const home = approverHome(env);
    if (verified) {
      fs.writeFileSync(path.join(home, VERIFIED_FILE), `${new Date().toISOString()}\n`, { mode: 0o600 });
      logLine("info", `${VERIFIED_FILE} written: the robot may add from the next pass`);
      return 0;
    }
    try {
      const driver = await import(new URL("./spotify-allowlist.mjs", import.meta.url));
      const entries = await driver.list();
      // Rem's own terminal, not the service's log: the list he compares with the dashboard.
      console.log(`${entries.length} on the list:`);
      for (const e of entries) console.log(`  ${e.name} <${e.email}>`);
      console.log(`If that is your list, run: node ${fileURLToPath(import.meta.url)} --verified`);
      return 0;
    } catch (e) {
      logLine("error", `list failed: ${e?.name ?? "Error"}: ${e?.message ?? e}`);
      return 1;
    }
  }

  let home = approverHome(env);
  let fakeRig = null;
  if (fake) {
    const { startFakeRig } = await import("./fakes/rig.mjs");
    fakeRig = await startFakeRig({ channel: env.APPROVAL_CHANNEL?.trim() === "email" ? "email" : "push" });
    home = fakeRig.home;
  }
  try {
    const stateFile = path.join(home, "state.json");
    const lockFile = path.join(home, "approver.lock");
    if (!fs.existsSync(home)) {
      logLine("error", `${home} does not exist; run install.sh`);
      return 2;
    }
    if (!dryRun && !acquireLock(lockFile)) {
      logLine("info", "another pass holds the lock; nothing done");
      return 0;
    }
    try {
      const state = loadState(stateFile, logLine);
      if (unblock) {
        if (state.fence) {
          logLine("info", `block cleared by hand (was: ${state.fence.kind}, request ${state.fence.requestId})`);
          state.fence = null;
          state.lastSweepAt = null; // the next pass retries the blocked requests

          if (!dryRun) saveState(stateFile, state);
        } else logLine("info", "no block to clear");
        return 0;
      }
      let api;
      let mail;
      let driver;
      let conf = env;
      if (fakeRig) {
        ({ api, mail, driver } = fakeRig);
      } else {
        conf = { ...env, ...readEnvFile(path.join(home, "env")) };
        const missing = ["APP_URL", "APPROVER_SECRET"].filter((k) => !conf[k]);
        if (missing.length) {
          logLine("error", `${path.join(home, "env")} lacks ${missing.join(", ")}`);
          return 2;
        }
        api = apiClient({ appUrl: conf.APP_URL, secret: conf.APPROVER_SECRET });
        // The mail packages load only for the e-mail channel; the push channel never opens mail.
        mail = conf.APPROVAL_CHANNEL?.trim() === "email" ? await import(new URL("./mail.mjs", import.meta.url)) : {};
        driver = await import(new URL("./spotify-allowlist.mjs", import.meta.url));
      }
      const channel = conf.APPROVAL_CHANNEL?.trim() === "email" ? "email" : "push";
      const mode = conf.ALLOWLIST_MODE?.trim() === "manual" ? "manual" : "robot";
      const notifySh = fileURLToPath(new URL("./notify.sh", import.meta.url));
      const out = await runPass({
        api,
        mail,
        driver,
        state,
        persist: () => saveState(stateFile, state),
        spotifyStateMtimeMs: () => mtimeOrNull(path.join(home, "spotify-state.json")),
        log: logLine,
        dryRun,
        channel,
        mode,
        listVerified: Boolean(fakeRig) || fs.existsSync(path.join(home, VERIFIED_FILE)),
        notify: fakeRig
          ? async (text) => logLine("info", `push: ${text}`)
          : async (text) => {
              const r = spawnSync("bash", [notifySh, "say", text], { encoding: "utf8", timeout: 20_000, env: { ...env, APPROVER_HOME: home } });
              if (r.status !== 0) throw new Error(`notify.sh exited ${r.status}: ${(r.stderr ?? "").trim().slice(0, 200)}`);
            },
      });
      const counts = Object.entries(out)
        .filter(([k, v]) => k !== "errors" && v.length)
        .map(([k, v]) => `${k} ${v.length}`);
      logLine("info", `pass done${dryRun ? " (dry run)" : ""}: ${counts.join(", ") || "nothing to do"}${out.errors.length ? `, ${out.errors.length} errors` : ""}`);
      return out.errors.length ? 1 : 0;
    } catch (e) {
      logLine("error", `pass stopped: ${e?.name ?? "Error"}: ${e?.message ?? e}`);
      return 1;
    } finally {
      if (!dryRun) releaseLock(lockFile);
    }
  } finally {
    await fakeRig?.close();
  }
}

// No top-level await: fakes/rig.mjs imports this module, and a module still evaluating (awaiting
// main) would leave that import waiting on itself.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
