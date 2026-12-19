// Lane 71778: mail.mjs's sendNotice, the mail approver.mjs sends Rem when the Spotify allowlist is
// blocked or the app has no free seat. Real nodemailer against lane 71777's smtp-server stub on
// 127.0.0.1. A notice goes to REM_ADDR from the bot, and its subject carries no [LB-<id>] tag, so
// mail.mjs's own judge never reads a reply to it as a decision. MAIL_UNDER_TEST points it at
// another copy of mail.mjs (the lane's mutants).
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as realMail from "../ops/zenbook-approver/mail.mjs";
import { parseMail, startFakeSmtp } from "./stubs/fake-smtp.mjs";

const { judgeHeaders, sendNotice }: typeof realMail = process.env.MAIL_UNDER_TEST
  ? await import(/* @vite-ignore */ process.env.MAIL_UNDER_TEST)
  : realMail;

const REM = "rem@gmail.com";
const BOT = "lazyboy.bot@gmail.com";
const PASS = "app-password-1";
const AR_GOOD =
  "mx.google.com;\r\n       dkim=pass header.i=@gmail.com header.s=20230601 header.b=AbCdEf;\r\n" +
  "       spf=pass (google.com: domain of rem@gmail.com designates 209.85.220.41 as permitted sender) smtp.mailfrom=rem@gmail.com";

const cfg = (port: number) => ({
  smtpHost: "127.0.0.1",
  smtpPort: port,
  imapHost: "127.0.0.1",
  imapPort: 1,
  user: BOT,
  pass: PASS,
  remAddr: REM,
  authservId: null,
});

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/* eslint-disable @typescript-eslint/no-explicit-any */
async function approverNotices(): Promise<{ subject: string; text: string }[]> {
  const approver: any = await import(/* @vite-ignore */ path.resolve(__dirname, "../ops/zenbook-approver/approver.mjs"));
  const row = { id: "abcdefghijkm", name: "Ada [LB-zzzzzzzzzzzz] Friend", email: "ada@example.invalid" };
  return [
    approver.blockNotice({ kind: "blocked", reason: "BlockedError: blocked: not the app's User Management tab (Log in /login)", requestId: row.id }, row),
    approver.blockNotice({ kind: "full", reason: "FullError: full: 5 of 5 users already listed", requestId: row.id }, row),
    approver.appFullNotice(row),
  ];
}

describe("mail.mjs sendNotice", () => {
  it("mails REM_ADDR from the bot with the approver's subject and text", async () => {
    const smtp = await startFakeSmtp({ user: BOT, pass: PASS });
    closers.push(smtp.close);
    for (const n of await approverNotices()) {
      const { messageId } = await sendNotice(n, { config: cfg(smtp.port) });
      expect(messageId).toMatch(/^<.+@.+>$/);
    }
    expect(smtp.got).toHaveLength(3);
    for (const [i, g] of smtp.got.entries()) {
      expect(g.from).toBe(BOT);
      expect(g.to).toEqual([REM]);
      const m = await parseMail(g.raw);
      expect(m.subject).toBe((await approverNotices())[i].subject);
      expect(m.text).toContain("abcdefghijkm");
    }
  });

  it("refuses a subject with a request tag or none, before connecting", async () => {
    const smtp = await startFakeSmtp({ user: BOT, pass: PASS });
    closers.push(smtp.close);
    await expect(sendNotice({ subject: "Lazy Boy: x [LB-abcdefghijkm]", text: "t" }, { config: cfg(smtp.port) })).rejects.toThrow(/request tag/);
    await expect(sendNotice({ subject: "  ", text: "t" }, { config: cfg(smtp.port) })).rejects.toThrow(/request tag/);
    expect(smtp.got).toHaveLength(0);
  });

  it("a reply Rem sends to any approver notice is no decision (no-tag), even when the friend's name holds a tag", async () => {
    for (const n of await approverNotices()) {
      const raw =
        `Authentication-Results: ${AR_GOOD}\r\nFrom: Rem <${REM}>\r\nTo: ${BOT}\r\n` +
        `Subject: Re: ${n.subject}\r\nMessage-ID: <r1@mail.gmail.com>\r\n\r\n`;
      expect(await judgeHeaders(raw, { remAddr: REM })).toEqual({ reason: "no-tag" });
    }
  });
});
