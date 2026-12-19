// Lane 71777: ops/zenbook-approver/mail.mjs, the approver's request mail to Rem and his
// "ok" / "no" replies read back. Real nodemailer against smtp-server on 127.0.0.1, real ImapFlow
// against tests/stubs/fake-imap.mjs; no real mailbox, no network beyond loopback.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  authVerdict,
  cleanName,
  composeApprovalRequest,
  decisionOf,
  headerList,
  imapOptions,
  loadMailConfig,
  parseAuthResults,
  readDecisions,
  sendApprovalRequest,
  smtpOptions,
} from "../ops/zenbook-approver/mail.mjs";
import { startFakeImap } from "./stubs/fake-imap.mjs";
import { parseMail, startFakeSmtp } from "./stubs/fake-smtp.mjs";

const REM = "rem@gmail.com";
const BOT = "lazyboy.bot@gmail.com";
const PASS = "app-password-1";

type Cfg = ReturnType<typeof loadMailConfig>;
function cfg(over: Partial<Cfg> = {}): Cfg {
  return {
    smtpHost: "127.0.0.1",
    smtpPort: 1,
    imapHost: "127.0.0.1",
    imapPort: 1,
    user: BOT,
    pass: PASS,
    remAddr: REM,
    authservId: null,
    ...over,
  };
}

// Gmail's own form of the header for a reply Rem sends from Gmail.
const AR_GOOD =
  "mx.google.com;\r\n       dkim=pass header.i=@gmail.com header.s=20230601 header.b=AbCdEf;\r\n" +
  "       spf=pass (google.com: domain of rem@gmail.com designates 209.85.220.41 as permitted sender) smtp.mailfrom=rem@gmail.com;\r\n" +
  "       dmarc=pass (p=NONE sp=QUARANTINE dis=NONE) header.from=gmail.com";
const AR_SPOOF =
  "mx.google.com;\r\n       spf=softfail (google.com: domain of transitioning rem@gmail.com does not designate 203.0.113.9 as permitted sender) smtp.mailfrom=rem@gmail.com;\r\n" +
  "       dmarc=fail (p=NONE sp=QUARANTINE dis=NONE) header.from=gmail.com";

let seq = 0;
function reply(o: {
  id?: string | null;
  subject?: string;
  from?: string;
  ar?: string[] | null;
  body?: string;
  html?: string;
  messageId?: string;
  extraTop?: string[];
  extraHeaders?: string[];
}) {
  seq++;
  const subject = o.subject ?? `Re: Lazy Boy: Sam Friend wants in [LB-${o.id ?? "aaaabbbbcccc"}]`;
  const ar = o.ar === null ? [] : (o.ar ?? [AR_GOOD]);
  const lines = [
    `Delivered-To: ${BOT}`,
    ...(o.extraTop ?? []),
    "Received: by 2002:a05:6a10:1234 with SMTP id x; Sat, 19 Dec 2026 07:05:01 -0800 (PST)",
    ...ar.map((v) => `Authentication-Results: ${v}`),
    `From: ${o.from ?? `Rem <${REM}>`}`,
    `To: Lazy Boy <${BOT}>`,
    `Subject: ${subject}`,
    `Message-ID: ${o.messageId ?? `<reply-${seq}@mail.gmail.com>`}`,
    "In-Reply-To: <req-1@gmail.com>",
    "Date: Sat, 19 Dec 2026 02:05:00 -0500",
    "MIME-Version: 1.0",
    ...(o.extraHeaders ?? []),
  ];
  if (o.html !== undefined) {
    lines.push("Content-Type: text/html; charset=UTF-8", "", o.html);
  } else {
    lines.push("Content-Type: text/plain; charset=UTF-8", "", o.body ?? "ok\r\n\r\nOn Sat, Dec 19, 2026 at 2:04 AM Lazy Boy <lazyboy.bot@gmail.com> wrote:\r\n> Sam Friend (sam@example.com) asked to join Lazy Boy.");
  }
  return lines.join("\r\n") + "\r\n";
}

const servers: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

async function imapWith(sources: string[], internalDate = new Date()) {
  const srv = await startFakeImap({
    user: BOT,
    pass: PASS,
    messages: sources.map((source, i) => ({ uid: 10 + i, internalDate, source })),
  });
  servers.push(srv);
  return srv;
}

async function decide(sources: string[], opts: { known?: string[]; config?: Partial<Cfg>; since?: Date; internalDate?: Date } = {}) {
  const srv = await imapWith(sources, opts.internalDate);
  const logs: string[] = [];
  const decisions = await readDecisions({
    config: cfg({ imapPort: srv.port, ...opts.config }),
    known: opts.known ?? ["aaaabbbbcccc", "ddddeeeeffff"],
    since: opts.since,
    log: (l: string) => logs.push(l),
  });
  return { decisions, logs, commands: srv.commands };
}

describe("readDecisions over IMAP (fake server)", () => {
  it("binds a genuine ok reply to its request and opens the mailbox read-only", async () => {
    const { decisions, logs, commands } = await decide([reply({ messageId: "<ok-1@mail.gmail.com>" })]);
    expect(decisions).toEqual([{ id: "aaaabbbbcccc", decision: "ok", messageId: "<ok-1@mail.gmail.com>" }]);
    expect(logs).toEqual([]);
    expect(commands.some((c) => c.startsWith("EXAMINE"))).toBe(true);
    for (const c of commands) expect(c).not.toMatch(/^(UID )?(SELECT|STORE|COPY|MOVE|EXPUNGE|APPEND|DELETE)\b/);
  });

  it("returns no for a no reply", async () => {
    const { decisions } = await decide([reply({ id: "ddddeeeeffff", body: "No\r\n\r\n> Sam asked" })]);
    expect(decisions).toEqual([{ id: "ddddeeeeffff", decision: "no", messageId: expect.any(String) }]);
  });

  it("ignores a reply from another address, even one that passes its own domain's checks", async () => {
    const ar = "mx.google.com; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=sam@example.com";
    const { decisions, logs } = await decide([reply({ from: "Sam <sam@example.com>", ar: [ar] })]);
    expect(decisions).toEqual([]);
    expect(logs).toEqual(["mail: skipped uid=10 reason=from-not-rem id=aaaabbbbcccc"]);
  });

  it("ignores Rem's address in a display name over another address", async () => {
    const { decisions, logs } = await decide([reply({ from: `"${REM}" <sam@example.com>` })]);
    expect(decisions).toEqual([]);
    expect(logs[0]).toContain("reason=from-not-rem");
  });

  it("ignores a spoofed From: rem without dkim or spf pass", async () => {
    const { decisions, logs } = await decide([reply({ ar: [AR_SPOOF] })]);
    expect(decisions).toEqual([]);
    expect(logs).toEqual(["mail: skipped uid=10 reason=auth-not-pass id=aaaabbbbcccc"]);
  });

  it("ignores a spoofed From: rem with no Authentication-Results at all", async () => {
    const { decisions, logs } = await decide([reply({ ar: null })]);
    expect(decisions).toEqual([]);
    expect(logs[0]).toContain("reason=no-auth-results");
  });

  it("trusts only the topmost Authentication-Results: a forged pass below the receiver's fail is ignored", async () => {
    const forged = "mx.google.com; dkim=pass header.i=@gmail.com; spf=pass smtp.mailfrom=rem@gmail.com";
    const { decisions, logs } = await decide([reply({ ar: [AR_SPOOF, forged] })]);
    expect(decisions).toEqual([]);
    expect(logs[0]).toContain("reason=auth-not-pass");
  });

  it("does not read a pass out of a comment", async () => {
    // A comment may hold a ";": read as a separator, its text would parse as a dkim pass.
    const ar = "mx.google.com; spf=fail (sender said; dkim=pass header.d=gmail.com ) smtp.mailfrom=rem@gmail.com";
    const { decisions } = await decide([reply({ ar: [ar] })]);
    expect(decisions).toEqual([]);
  });

  it("ignores a pass for another domain (dkim d= or spf mailfrom elsewhere)", async () => {
    const ar = "mx.google.com; dkim=pass header.d=evil.example; spf=pass smtp.mailfrom=bounce@evil.example";
    const { decisions, logs } = await decide([reply({ ar: [ar] })]);
    expect(decisions).toEqual([]);
    expect(logs[0]).toContain("reason=auth-not-pass");
  });

  it("with AUTHSERV_ID set, ignores a topmost header from another server", async () => {
    const pinned = await decide([reply({})], { config: { authservId: "mx.google.com" } });
    expect(pinned.decisions).toHaveLength(1);
    const other = await decide([reply({ ar: [AR_GOOD.replace("mx.google.com", "relay.evil.example")] })], {
      config: { authservId: "mx.google.com" },
    });
    expect(other.decisions).toEqual([]);
    expect(other.logs[0]).toContain("reason=auth-results-other-server");
  });

  it("ignores a reply with no [LB-<id>] tag, a malformed tag, or two different tags", async () => {
    const { decisions, logs } = await decide([
      reply({ subject: "Re: Lazy Boy: Sam Friend wants in" }),
      reply({ subject: "Re: Lazy Boy: Sam Friend wants in [LB-]" }),
      reply({ subject: "Re: [LB-aaaabbbbcccc] and [LB-ddddeeeeffff]" }),
    ]);
    expect(decisions).toEqual([]);
    expect(logs).toEqual([
      "mail: skipped uid=10 reason=no-tag",
      "mail: skipped uid=11 reason=no-tag",
      "mail: skipped uid=12 reason=several-tags",
    ]);
  });

  it("ignores a tag naming a request the approver never mailed", async () => {
    const { decisions, logs } = await decide([reply({ id: "zzzzzzzzzzzz" })]);
    expect(decisions).toEqual([]);
    expect(logs).toEqual(["mail: skipped uid=10 reason=unknown-id id=zzzzzzzzzzzz"]);
  });

  it("ignores a quoted ok below a different first line", async () => {
    const body = "Who is this?\r\n\r\n> ok\r\n> Sam Friend (sam@example.com) asked to join Lazy Boy.";
    const { decisions, logs } = await decide([reply({ body })]);
    expect(decisions).toEqual([]);
    expect(logs).toEqual(["mail: skipped uid=10 reason=no-decision-line id=aaaabbbbcccc"]);
  });

  it("reads the first unquoted line under a leading quote", async () => {
    const { decisions } = await decide([reply({ body: "> Sam Friend asked to join Lazy Boy.\r\n\r\nOkay." })]);
    expect(decisions.map((d) => d.decision)).toEqual(["ok"]);
  });

  it("reads an HTML-only reply, its quote kept out", async () => {
    const html = '<div dir="ltr">OK</div><div class="gmail_quote"><blockquote>no</blockquote></div>';
    const { decisions } = await decide([reply({ html })]);
    expect(decisions.map((d) => d.decision)).toEqual(["ok"]);
  });

  it("keeps the first decision per request: a duplicate ok and a later no are ignored", async () => {
    const { decisions, logs } = await decide([
      reply({ messageId: "<first@mail.gmail.com>" }),
      reply({ messageId: "<second@mail.gmail.com>" }),
      reply({ body: "no" }),
    ]);
    expect(decisions).toEqual([{ id: "aaaabbbbcccc", decision: "ok", messageId: "<first@mail.gmail.com>" }]);
    expect(logs).toEqual([
      "mail: skipped uid=11 reason=duplicate id=aaaabbbbcccc",
      "mail: skipped uid=12 reason=later-conflicting id=aaaabbbbcccc",
    ]);
  });

  it("a spoofed reply first does not take the request's one decision from Rem's later genuine one", async () => {
    const { decisions } = await decide([reply({ ar: [AR_SPOOF], body: "no" }), reply({ messageId: "<real@mail.gmail.com>" })]);
    expect(decisions).toEqual([{ id: "aaaabbbbcccc", decision: "ok", messageId: "<real@mail.gmail.com>" }]);
  });

  it("ignores Rem's auto-reply (Auto-Submitted), and reads one marked Auto-Submitted: no", async () => {
    const { decisions, logs } = await decide([reply({ extraHeaders: ["Auto-Submitted: auto-replied"], body: "Yes, I am away until Monday." })]);
    expect(decisions).toEqual([]);
    expect(logs[0]).toContain("reason=auto-submitted");
    const auto = await decide([reply({ extraHeaders: ["Auto-Submitted: auto-replied"], body: "ok" })]);
    expect(auto.decisions).toEqual([]);
    const human = await decide([reply({ extraHeaders: ["Auto-Submitted: no"] })]);
    expect(human.decisions).toHaveLength(1);
  });

  it("ignores a message with two From headers", async () => {
    const { decisions, logs } = await decide([reply({ extraTop: [`From: Rem <${REM}>`] })]);
    expect(decisions).toEqual([]);
    expect(logs[0]).toContain("reason=from-count");
  });

  it("logs no name or address of the friend", async () => {
    const { logs } = await decide([reply({ from: "Sam <sam@example.com>" }), reply({ subject: "Re: Sam Friend wants in", body: "ok" })]);
    for (const l of logs) expect(l).not.toMatch(/sam|example\.com|Friend/i);
  });

  it("scans only mail since the lookback date", async () => {
    const old = new Date(Date.UTC(2026, 10, 1));
    const { decisions } = await decide([reply({})], { internalDate: old, since: new Date(Date.UTC(2026, 11, 1)) });
    expect(decisions).toEqual([]);
  });

  it("refuses a wrong password (throws, decides nothing)", async () => {
    const srv = await imapWith([reply({})]);
    await expect(readDecisions({ config: cfg({ imapPort: srv.port, pass: "wrong" }), known: ["aaaabbbbcccc"], log: () => {} })).rejects.toThrow();
  });
});

describe("decisionOf", () => {
  it.each([
    ["ok", "ok"],
    ["OK", "ok"],
    ["Okay.", "ok"],
    ["yes!", "ok"],
    ["Y", "ok"],
    ["\r\n\r\n  ok  \r\n", "ok"],
    ["\u200bok", "ok"],
    ["no", "no"],
    ["N", "no"],
    ["No.", "no"],
    ["ok then", null],
    ["not ok", null],
    ["nope", null],
    ["> ok", null],
    ["", null],
    ["sure\r\nok", null],
  ])("%j -> %j", (text, want) => {
    expect(decisionOf(text)).toBe(want);
  });
});

describe("Authentication-Results parsing", () => {
  it("parses Gmail's header, comments dropped", () => {
    const ar = parseAuthResults(AR_GOOD.replace(/\r\n/g, ""));
    expect(ar.authservId).toBe("mx.google.com");
    expect(ar.results.map((r: { method: string; result: string }) => `${r.method}=${r.result}`)).toEqual(["dkim=pass", "spf=pass", "dmarc=pass"]);
    expect(ar.results[0].props["header.i"]).toBe("@gmail.com");
    expect(ar.results[1].props["smtp.mailfrom"]).toBe("rem@gmail.com");
  });

  // Lane 71796 (M1): spf=pass alone, which gmail.com gives any Gmail sender, is refused.
  it("refuses spf=pass alone with mailfrom in Rem's domain; accepts dkim header.d alone", () => {
    const h = (v: string) => headerList(`Authentication-Results: ${v}\r\n\r\n`);
    expect(authVerdict(h("mx.example; spf=pass smtp.mailfrom=rem@gmail.com"), "gmail.com")).toBe("auth-not-pass");
    expect(authVerdict(h("mx.example; spf=pass smtp.mailfrom=gmail.com"), "gmail.com")).toBe("auth-not-pass");
    expect(authVerdict(h("mx.example; dkim=pass header.d=gmail.com"), "gmail.com")).toBeNull();
    expect(authVerdict(h("mx.example; dkim = pass (good) header.d = GMAIL.COM"), "gmail.com")).toBeNull();
    expect(authVerdict(h("mx.example; dkim=pass header.d=mail.gmail.com"), "gmail.com")).toBe("auth-not-pass");
    expect(authVerdict(h("mx.example; dkim=neutral header.d=gmail.com; spf=none"), "gmail.com")).toBe("auth-not-pass");
    expect(authVerdict(h("mx.example; dmarc=pass header.from=gmail.com"), "gmail.com")).toBe("auth-not-pass");
  });
});

describe("sendApprovalRequest over SMTP (smtp-server on loopback)", () => {
  async function smtpCapture() {
    const srv = await startFakeSmtp({ user: BOT, pass: PASS });
    servers.push(srv);
    return srv;
  }

  it("mails Rem the request with its tag, and his reply to it binds back to the request", async () => {
    const { port, got } = await smtpCapture();
    const { messageId } = await sendApprovalRequest({ id: "aaaabbbbcccc", name: "Sam Friend", email: "sam@example.com" }, { config: cfg({ smtpPort: port }) });
    expect(got).toHaveLength(1);
    expect(got[0].from).toBe(BOT);
    expect(got[0].to).toEqual([REM]);
    const sent = await parseMail(got[0].raw);
    expect(sent.subject).toBe("Lazy Boy: Sam Friend wants in [LB-aaaabbbbcccc]");
    expect(sent.messageId).toBe(messageId);
    expect(sent.text).toContain("sam@example.com");
    expect(sent.text).toMatch(/Reply "ok"/);
    expect(sent.text).toMatch(/Reply "no"/);
    // The request's own text never reads as a decision, so Rem's blank reply decides nothing.
    expect(decisionOf(sent.text)).toBeNull();

    const quoted = String(sent.text)
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\r\n");
    const answer = reply({ subject: `Re: ${sent.subject}`, body: `ok\r\n\r\nOn Sat, Lazy Boy wrote:\r\n${quoted}` });
    const { decisions } = await decide([answer], { known: ["aaaabbbbcccc"] });
    expect(decisions.map((d) => [d.id, d.decision])).toEqual([["aaaabbbbcccc", "ok"]]);
  });

  it("keeps a second tag, brackets, newlines and bidi controls in the name out of the subject", async () => {
    const { port, got } = await smtpCapture();
    await sendApprovalRequest(
      { id: "aaaabbbbcccc", name: "Eve [LB-ddddeeeeffff]\r\nBcc: x@evil.example \u202Egnp.exe", email: "eve@example.com" },
      { config: cfg({ smtpPort: port }) },
    );
    const sent = await parseMail(got[0].raw);
    expect([...String(sent.subject).matchAll(/\[LB-([^\]]*)\]/g)].map((m) => m[1])).toEqual(["aaaabbbbcccc"]);
    expect(sent.bcc).toBeUndefined();
    expect(got[0].to).toEqual([REM]);
    expect(sent.subject).not.toMatch(/[\r\n\u202E]/);
  });

  it("refuses an id that cannot round-trip in the tag", () => {
    expect(() => composeApprovalRequest({ id: "a]b", name: "x", email: "x@example.com" })).toThrow(/tag-safe/);
    expect(() => composeApprovalRequest({ id: "", name: "x", email: "x@example.com" })).toThrow(/tag-safe/);
  });

  it("cleanName caps length and falls back for an empty name", () => {
    expect(cleanName("   ")).toBe("Someone");
    expect(cleanName("x".repeat(200))).toHaveLength(80);
  });
});

describe("config and transport security", () => {
  it("reads the env file, the process env filling a missing key", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lb-mail-"));
    const file = path.join(dir, "env");
    writeFileSync(
      file,
      [
        "# approver",
        "SMTP_HOST=smtp.gmail.com",
        "SMTP_PORT=465",
        "export IMAP_HOST='imap.gmail.com'",
        'IMAP_PORT="993"',
        `MAIL_USER=${BOT}`,
        "REM_ADDR=Rem@Gmail.com",
        "APP_URL=https://example.invalid",
      ].join("\n"),
    );
    const c = loadMailConfig({ file, env: { MAIL_PASS: "from-env" } });
    expect(c).toMatchObject({ smtpHost: "smtp.gmail.com", smtpPort: 465, imapHost: "imap.gmail.com", imapPort: 993, user: BOT, pass: "from-env", remAddr: "rem@gmail.com", authservId: null });
    expect(() => loadMailConfig({ file, env: {} })).toThrow(/MAIL_PASS is not set/);
    rmSync(dir, { recursive: true });
  });

  it("uses TLS on 465/993, requires STARTTLS on other ports, and allows plain only on loopback", () => {
    expect(smtpOptions(cfg({ smtpHost: "smtp.gmail.com", smtpPort: 465 }))).toMatchObject({ secure: true });
    expect(smtpOptions(cfg({ smtpHost: "smtp.gmail.com", smtpPort: 587 }))).toMatchObject({ secure: false, requireTLS: true });
    expect(smtpOptions(cfg({ smtpHost: "smtp.gmail.com", smtpPort: 587 }))).not.toHaveProperty("ignoreTLS");
    expect(imapOptions(cfg({ imapHost: "imap.gmail.com", imapPort: 993 }))).toMatchObject({ secure: true });
    expect(imapOptions(cfg({ imapHost: "imap.gmail.com", imapPort: 143 }))).toMatchObject({ secure: false, doSTARTTLS: true });
    expect(imapOptions(cfg({ imapPort: 1143 }))).toMatchObject({ secure: false, doSTARTTLS: false });
  });

  it("pins the same exact versions in the Zenbook's package.json as the repo's tests run", () => {
    const root = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8"));
    const zen = JSON.parse(readFileSync(path.resolve(__dirname, "../ops/zenbook-approver/package.json"), "utf8"));
    for (const name of ["nodemailer", "imapflow", "mailparser"]) {
      expect(zen.dependencies[name]).toMatch(/^\d+\.\d+\.\d+$/);
      expect(root.devDependencies[name]).toBe(zen.dependencies[name]);
    }
  });
});
