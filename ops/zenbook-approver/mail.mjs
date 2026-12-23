// The approver's mail: one request mail to Rem per join request, and Rem's "ok" / "no" replies
// read back from the bot mailbox. Node 20, ES modules, no build step; runs on the Zenbook
// beside approver.mjs (lane 71778), which owns state.json and the calls to the app.
//
//   sendApprovalRequest({id, name, email}) -> {messageId}
//   readDecisions({known?, since?}) -> [{id, decision: "ok" | "no", messageId}]
//   sendNotice({subject, text}) -> {messageId}   (lane 71778: no [LB- tag, so no reply counts)
//
// A reply counts only when all of these hold; anything else is skipped and logged (the reason
// and the IMAP uid, never a name or an address):
//   - the subject carries exactly one request tag `[LB-<id>]` (and, given `known`, a known id);
//   - it has one From header, with one address, equal to REM_ADDR;
//   - the topmost Authentication-Results header (the one Rem's reply gained last, at the
//     bot mailbox's own provider; a sender cannot put a header above it) shows dkim=pass for
//     REM_ADDR's domain (header.d, or header.i's domain) or spf=pass with smtp.mailfrom in that
//     domain [lane 71796, M1 of lane 71780's section 7: spf=pass alone no longer counts, since SPF
//     covers the envelope sender and for gmail.com passes for mail from any Gmail user; dkim=pass
//     only]. AUTHSERV_ID, when set in the env file, must name that header's server;
//   - it is not an auto-reply (an Auto-Submitted header other than "no");
//   - the first line that is neither blank nor quoted (">") is ok/okay/yes/y or no/n, any case,
//     trailing "." or "!" allowed.
// One decision per id: the earliest such reply (lowest IMAP uid). A later reply for the same
// id is logged as a duplicate and never overrides it, so a "no" after an "ok" changes nothing.
//
// The mailbox is opened read-only (EXAMINE) and never written: every run reads the replies of
// the last LOOKBACK_DAYS again, so the approver skips a decision whose request is no longer
// pending (the app answers 409 to an illegal transition).
//
// Config, from ~/lazyboy-approver/env (KEY=VALUE lines; a key absent there falls back to the
// process environment): SMTP_HOST SMTP_PORT IMAP_HOST IMAP_PORT MAIL_USER MAIL_PASS REM_ADDR,
// optional AUTHSERV_ID. Port 465 (SMTP) and 993 (IMAP) are TLS from the start; any other port
// must upgrade with STARTTLS, except on a loopback host (the tests' fake servers).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

export const ENV_FILE = path.join(homedir(), "lazyboy-approver", "env");
export const LOOKBACK_DAYS = 30;
const REQUIRED_KEYS = ["SMTP_HOST", "SMTP_PORT", "IMAP_HOST", "IMAP_PORT", "MAIL_USER", "MAIL_PASS", "REM_ADDR"];
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TAG_RE = /\[LB-([A-Za-z0-9_-]{1,64})\]/g;
const OK_WORDS = new Set(["ok", "okay", "yes", "y"]);
const NO_WORDS = new Set(["no", "n"]);
const TIMEOUTS = { connectionTimeout: 30_000, greetingTimeout: 15_000, socketTimeout: 60_000 };

/** KEY=VALUE lines (systemd EnvironmentFile style): `#` comments, blank lines, an optional
 *  `export `, and one pair of matching surrounding quotes are allowed. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** @typedef {{smtpHost: string, smtpPort: number, imapHost: string, imapPort: number, user: string, pass: string, remAddr: string, authservId: string | null}} MailConfig */

/** The mail settings. Throws naming the first missing or malformed key, never a value.
 *  @param {{file?: string, env?: Record<string, string | undefined>}} [opts]
 *  @returns {MailConfig} */
export function loadMailConfig({ file = ENV_FILE, env = process.env } = {}) {
  let fromFile = {};
  try {
    fromFile = parseEnvFile(readFileSync(file, "utf8"));
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  const get = (k) => (fromFile[k] !== undefined && fromFile[k] !== "" ? fromFile[k] : env[k]);
  for (const k of REQUIRED_KEYS) {
    if (!get(k)) throw new Error(`mail config: ${k} is not set (${file})`);
  }
  const port = (k) => {
    const n = Number(get(k));
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`mail config: ${k} is not a port`);
    return n;
  };
  const remAddr = String(get("REM_ADDR")).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(remAddr)) throw new Error("mail config: REM_ADDR is not an address");
  return {
    smtpHost: get("SMTP_HOST"),
    smtpPort: port("SMTP_PORT"),
    imapHost: get("IMAP_HOST"),
    imapPort: port("IMAP_PORT"),
    user: get("MAIL_USER"),
    pass: get("MAIL_PASS"),
    remAddr,
    authservId: get("AUTHSERV_ID") ? String(get("AUTHSERV_ID")).trim().toLowerCase() : null,
  };
}

function isLoopback(host) {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/** nodemailer's transport options: TLS on 465, STARTTLS required elsewhere, plain only on loopback. */
export function smtpOptions(cfg) {
  const base = { host: cfg.smtpHost, port: cfg.smtpPort, auth: { user: cfg.user, pass: cfg.pass }, ...TIMEOUTS };
  if (cfg.smtpPort === 465) return { ...base, secure: true };
  if (isLoopback(cfg.smtpHost)) return { ...base, secure: false, ignoreTLS: true };
  return { ...base, secure: false, requireTLS: true };
}

/** ImapFlow's options: TLS on 993, STARTTLS required elsewhere, plain only on loopback. */
export function imapOptions(cfg) {
  const base = {
    host: cfg.imapHost,
    port: cfg.imapPort,
    auth: { user: cfg.user, pass: cfg.pass },
    logger: false,
    disableCompression: true,
    ...TIMEOUTS,
  };
  if (cfg.imapPort === 993) return { ...base, secure: true };
  if (isLoopback(cfg.imapHost)) return { ...base, secure: false, doSTARTTLS: false };
  return { ...base, secure: false, doSTARTTLS: true };
}

// Control characters, line and paragraph separators, zero-width and bidi-override characters:
// none may reach a header, and none may make the subject read differently from what it holds.
const INVISIBLE_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** The friend's name as the subject shows it: one line, no brackets (so it cannot carry a
 *  second `[LB-...]` tag), at most 80 characters. */
export function cleanName(name) {
  const s = String(name ?? "")
    .normalize("NFKC")
    .replace(INVISIBLE_RE, " ")
    .replace(/[[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return s || "Someone";
}

function cleanEmail(email) {
  return String(email ?? "").replace(INVISIBLE_RE, "").trim().slice(0, 254);
}

/** The request mail for one join request. */
export function composeApprovalRequest({ id, name, email }) {
  const sid = String(id ?? "");
  if (!ID_RE.test(sid)) throw new Error("mail: request id is not tag-safe");
  const who = cleanName(name);
  const addr = cleanEmail(email);
  if (!addr) throw new Error("mail: request has no e-mail");
  return {
    subject: `Lazy Boy: ${who} wants in [LB-${sid}]`,
    text: [
      `${who} (${addr}) asked to join Lazy Boy.`,
      "",
      `Reply "ok" to add ${addr} to the Spotify app's User Management and let them connect.`,
      'Reply "no" to turn the request down.',
      "",
      "Only the first line of your reply is read; anything else leaves the request waiting.",
      "",
      `Request LB-${sid}`,
      "",
    ].join("\n"),
  };
}

/** Sends one request mail to REM_ADDR from MAIL_USER. Throws when the server refuses it.
 *  @param {{id: string, name: string, email: string}} request
 *  @param {{config?: MailConfig}} [opts]
 *  @returns {Promise<{messageId: string}>} */
export async function sendApprovalRequest(request, { config } = {}) {
  const cfg = config ?? loadMailConfig();
  const { subject, text } = composeApprovalRequest(request);
  const tx = nodemailer.createTransport(smtpOptions(cfg));
  try {
    const info = await tx.sendMail({ from: { name: "Lazy Boy", address: cfg.user }, to: cfg.remAddr, subject, text });
    if (info.rejected?.length) throw new Error("mail: the server refused the recipient");
    return { messageId: info.messageId };
  } finally {
    tx.close();
  }
}

/** A mail to REM_ADDR that asks for no reply (lane 71778: approver.mjs's block and no-seat
 *  notices). Its subject must be one line and carry no `[LB-` tag, so a reply to it is never
 *  read as a decision. Throws when the subject breaks that or the server refuses the mail.
 *  @param {{subject: string, text: string}} notice
 *  @param {{config?: MailConfig}} [opts]
 *  @returns {Promise<{messageId: string}>} */
export async function sendNotice({ subject, text }, { config } = {}) {
  const s = String(subject ?? "").replace(INVISIBLE_RE, " ").replace(/\s+/g, " ").trim();
  if (!s || /\[LB-/i.test(s)) throw new Error("mail: a notice needs a subject without a request tag");
  const cfg = config ?? loadMailConfig();
  const tx = nodemailer.createTransport(smtpOptions(cfg));
  try {
    const info = await tx.sendMail({ from: { name: "Lazy Boy", address: cfg.user }, to: cfg.remAddr, subject: s, text: String(text ?? "") });
    if (info.rejected?.length) throw new Error("mail: the server refused the recipient");
    return { messageId: info.messageId };
  } finally {
    tx.close();
  }
}

// --- reading replies ---------------------------------------------------------------------

/** The header block of a raw message as [{name (lowercase), value (unfolded)}], in order. */
export function headerList(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
  const end = text.search(/\r?\n\r?\n/);
  const block = end === -1 ? text : text.slice(0, end);
  const out = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) {
      out[out.length - 1].value += " " + line.trim();
      continue;
    }
    const i = line.indexOf(":");
    if (i <= 0) continue;
    out.push({ name: line.slice(0, i).trim().toLowerCase(), value: line.slice(i + 1).trim() });
  }
  return out;
}

// RFC 8601 comments are parenthesized and may nest; quoted strings keep their parentheses.
function stripComments(s) {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      out += c;
      if (c === "\\" && i + 1 < s.length) out += s[++i];
      else if (c === '"') quoted = false;
    } else if (depth > 0) {
      if (c === "\\") i++;
      else if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0) out += " ";
      }
    } else if (c === "(") depth = 1;
    else {
      if (c === '"') quoted = true;
      out += c;
    }
  }
  return out;
}

function splitOutsideQuotes(s, sep) {
  const parts = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted && c === "\\" && i + 1 < s.length) {
      cur += c + s[++i];
      continue;
    }
    if (c === '"') quoted = !quoted;
    if (c === sep && !quoted) {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  parts.push(cur);
  return parts;
}

/** One Authentication-Results value as {authservId, results: [{method, result, props}]}. */
export function parseAuthResults(value) {
  const parts = splitOutsideQuotes(stripComments(value), ";");
  const authservId = (parts[0] ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const results = [];
  for (const part of parts.slice(1)) {
    const s = part.replace(/\s*=\s*/g, "=").trim();
    const m = /^([A-Za-z0-9_-]+)(?:\/\d+)?=([A-Za-z]+)/.exec(s);
    if (!m) continue;
    /** @type {Record<string, string>} */
    const props = {};
    const re = /([A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+)=("(?:[^"\\]|\\.)*"|[^\s]+)/g;
    let p;
    while ((p = re.exec(s.slice(m[0].length)))) {
      let v = p[2];
      if (v.startsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, "$1");
      props[p[1].toLowerCase()] = v;
    }
    results.push({ method: m[1].toLowerCase(), result: m[2].toLowerCase(), props });
  }
  return { authservId, results };
}

function domainOf(v) {
  const s = String(v ?? "").trim().toLowerCase().replace(/\.$/, "");
  return s.includes("@") ? s.slice(s.lastIndexOf("@") + 1) : s;
}

/** Whether the topmost Authentication-Results header shows dkim=pass for `domain` (lane 71796: SPF alone no longer).
 *  Returns a reason string when it does not. */
export function authVerdict(headers, domain, authservId = null) {
  const top = headers.find((h) => h.name === "authentication-results");
  if (!top) return "no-auth-results";
  const ar = parseAuthResults(top.value);
  if (authservId && ar.authservId !== authservId) return "auth-results-other-server";
  const d = domain.toLowerCase();
  for (const r of ar.results) {
    if (r.result !== "pass") continue;
    if (r.method === "dkim" && (domainOf(r.props["header.d"]) === d || (r.props["header.i"] && domainOf(r.props["header.i"]) === d))) return null;
    // Lane 71796 (M1): no spf=pass alone; SPF for gmail.com passes for any Gmail sender.
  }
  return "auth-not-pass";
}

/** "ok", "no" or null from a reply's text: its first line that is neither blank nor quoted. */
export function decisionOf(text) {
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.normalize("NFKC").replace(INVISIBLE_RE, "").trim();
    if (!line || line.startsWith(">")) continue;
    const word = line.replace(/[.!\s]+$/, "").toLowerCase();
    if (OK_WORDS.has(word)) return "ok";
    if (NO_WORDS.has(word)) return "no";
    return null;
  }
  return null;
}

/** The header checks for one message: {id, messageId} or {reason}. */
export async function judgeHeaders(rawHeaders, { remAddr, authservId = null, known = null }) {
  const headers = headerList(rawHeaders);
  const count = (n) => headers.filter((h) => h.name === n).length;
  if (count("subject") !== 1) return { reason: "subject-count" };
  if (count("from") !== 1) return { reason: "from-count" };
  const text = Buffer.isBuffer(rawHeaders) ? rawHeaders.toString("utf8") : String(rawHeaders);
  const end = text.search(/\r?\n\r?\n/);
  const parsed = await simpleParser((end === -1 ? text : text.slice(0, end)) + "\r\n\r\n");
  const ids = new Set([...String(parsed.subject ?? "").matchAll(TAG_RE)].map((m) => m[1]));
  if (ids.size === 0) return { reason: "no-tag" };
  if (ids.size > 1) return { reason: "several-tags" };
  const [id] = ids;
  if (known && !known.has(id)) return { reason: "unknown-id", id };
  const from = parsed.from?.value ?? [];
  if (from.length !== 1 || String(from[0].address ?? "").toLowerCase() !== remAddr) return { reason: "from-not-rem", id };
  const auth = authVerdict(headers, remAddr.slice(remAddr.lastIndexOf("@") + 1), authservId);
  if (auth) return { reason: auth, id };
  // An auto-reply (Rem's vacation responder) passes every check above; RFC 3834 marks it.
  const auto = headers.find((h) => h.name === "auto-submitted");
  if (auto && auto.value.trim().toLowerCase() !== "no") return { reason: "auto-submitted", id };
  if (!parsed.messageId) return { reason: "no-message-id", id };
  return { id, messageId: parsed.messageId };
}

function defaultLog(line) {
  console.error(line);
}

/** Rem's decisions from the bot mailbox's INBOX. `known` (ids the approver mailed) drops a
 *  reply naming any other id; `since` (a Date) bounds the scan, LOOKBACK_DAYS by default.
 *  @param {{config?: MailConfig, known?: Iterable<string> | Map<string, unknown> | Record<string, unknown>, since?: Date, log?: (line: string) => void}} [opts]
 *  @returns {Promise<{id: string, decision: "ok" | "no", messageId: string}[]>} */
export async function readDecisions({ config, known, since, log = defaultLog } = {}) {
  const cfg = config ?? loadMailConfig();
  const knownSet = known ? knownIds(known) : null;
  const after = since ?? new Date(Date.now() - LOOKBACK_DAYS * 86_400_000);
  const imap = new ImapFlow(imapOptions(cfg));
  // ImapFlow throws an unhandled 'error' event; the failed command rejects on its own.
  imap.on("error", () => {});
  const candidates = [];
  const decisions = [];
  await imap.connect();
  try {
    const lock = await imap.getMailboxLock("INBOX", { readOnly: true });
    try {
      const uids = (await imap.search({ since: after }, { uid: true })) || [];
      const heads = [];
      if (uids.length) {
        for await (const m of imap.fetch(uids, { uid: true, headers: true }, { uid: true })) {
          heads.push({ uid: m.uid, headers: m.headers });
        }
      }
      heads.sort((a, b) => a.uid - b.uid);
      for (const h of heads) {
        const v = await judgeHeaders(h.headers ?? "", { remAddr: cfg.remAddr, authservId: cfg.authservId, known: knownSet });
        if (v.reason) log(`mail: skipped uid=${h.uid} reason=${v.reason}${v.id ? ` id=${v.id}` : ""}`);
        else candidates.push({ uid: h.uid, ...v });
      }
      const bodies = new Map();
      if (candidates.length) {
        for await (const m of imap.fetch(candidates.map((c) => c.uid), { uid: true, source: true }, { uid: true })) {
          bodies.set(m.uid, m.source);
        }
      }
      const decided = new Map();
      for (const c of candidates) {
        const source = bodies.get(c.uid);
        const decision = source ? decisionOf((await simpleParser(source)).text) : null;
        if (!decision) {
          log(`mail: skipped uid=${c.uid} reason=no-decision-line id=${c.id}`);
          continue;
        }
        const first = decided.get(c.id);
        if (first) {
          log(`mail: skipped uid=${c.uid} reason=${first.decision === decision ? "duplicate" : "later-conflicting"} id=${c.id}`);
          continue;
        }
        const d = { id: c.id, decision, messageId: c.messageId };
        decided.set(c.id, d);
        decisions.push(d);
      }
    } finally {
      lock.release();
    }
  } finally {
    await imap.logout().catch(() => {});
  }
  return decisions;
}

/** The ids in `known`: an array or Set of ids, a Map keyed by id, or an object keyed by id. */
function knownIds(known) {
  if (known instanceof Map) return new Set([...known.keys()].map(String));
  if (Array.isArray(known) || known instanceof Set) return new Set([...known].map(String));
  return new Set(Object.keys(known));
}
