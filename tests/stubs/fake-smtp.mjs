// An SMTP server on 127.0.0.1 for the approver mail tests (lane 71777): smtp-server, login
// required, no STARTTLS; every accepted message is kept in `got` with its envelope.
import { SMTPServer } from "smtp-server";
import { simpleParser } from "mailparser";

export async function startFakeSmtp({ user, pass }) {
  const got = [];
  const srv = new SMTPServer({
    authOptional: false,
    allowInsecureAuth: true,
    disabledCommands: ["STARTTLS"],
    logger: false,
    onAuth(auth, _session, cb) {
      if (auth.username === user && auth.password === pass) cb(null, { user });
      else cb(new Error("bad login"));
    },
    onData(stream, session, cb) {
      const chunks = [];
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", () => {
        got.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : "",
          to: session.envelope.rcptTo.map((r) => r.address),
          raw: Buffer.concat(chunks).toString("utf8"),
        });
        cb();
      });
    },
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    port: srv.server.address().port,
    got,
    close: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}

/** mailparser's simpleParser, for reading back what the fake server received. */
export function parseMail(raw) {
  return simpleParser(raw);
}
