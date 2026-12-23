// A minimal IMAP4rev1 server on 127.0.0.1 for the approver mail tests (lane 71777): LOGIN,
// LIST, SELECT/EXAMINE, UID SEARCH SINCE, UID FETCH (UID, INTERNALDATE, BODY[HEADER], BODY[]),
// NOOP, CLOSE, LOGOUT. Every command line is kept in `commands`, so a test can show which
// ones the client sent; a command it does not know (STORE, COPY, MOVE, EXPUNGE, APPEND, ...)
// answers NO and is kept too.
import net from "node:net";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function imapDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

function parseSinceDate(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s);
  if (!m) return null;
  return Date.UTC(Number(m[3]), MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase()), Number(m[1]));
}

// Arguments of a command line: atoms, quoted strings, literals already inlined as {n}\r\n<data>.
function tokenize(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === " ") {
      i++;
    } else if (s[i] === '"') {
      let v = "";
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\") i++;
        v += s[i++];
      }
      i++;
      out.push(v);
    } else if (s[i] === "{") {
      const m = /^\{(\d+)\+?\}\r\n/.exec(s.slice(i));
      const n = Number(m[1]);
      out.push(s.slice(i + m[0].length, i + m[0].length + n));
      i += m[0].length + n;
    } else if (s[i] === "(") {
      let depth = 0;
      let j = i;
      for (; j < s.length; j++) {
        if (s[j] === "(") depth++;
        else if (s[j] === ")" && --depth === 0) break;
      }
      out.push(s.slice(i, j + 1));
      i = j + 1;
    } else {
      let j = i;
      while (j < s.length && s[j] !== " ") {
        if (s[j] === "[") j = s.indexOf("]", j);
        j++;
      }
      out.push(s.slice(i, j));
      i = j;
    }
  }
  return out;
}

function inSet(set, uid, maxUid) {
  return set.split(",").some((part) => {
    const [a, b] = part.split(":");
    const lo = a === "*" ? maxUid : Number(a);
    const hi = b === undefined ? lo : b === "*" ? maxUid : Number(b);
    return uid >= Math.min(lo, hi) && uid <= Math.max(lo, hi);
  });
}

/** messages: [{uid, internalDate: Date, source: string}] */
export async function startFakeImap({ user, pass, messages }) {
  const commands = [];
  const sorted = [...messages].sort((a, b) => a.uid - b.uid);
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let pendingLiteral = 0;
    let selected = false;
    const send = (s) => sock.write(s);
    send("* OK fake IMAP ready\r\n");

    const handle = (line) => {
      const sp = line.indexOf(" ");
      const tag = line.slice(0, sp);
      const rest = line.slice(sp + 1);
      const args = tokenize(rest);
      let cmd = String(args.shift() ?? "").toUpperCase();
      let uidMode = false;
      if (cmd === "UID") {
        uidMode = true;
        cmd = String(args.shift() ?? "").toUpperCase();
      }
      commands.push((uidMode ? "UID " : "") + cmd + (cmd === "LOGIN" ? "" : " " + args.join(" ")));
      switch (cmd) {
        case "CAPABILITY":
          send("* CAPABILITY IMAP4rev1\r\n" + `${tag} OK CAPABILITY completed\r\n`);
          return;
        case "LOGIN":
          if (args[0] === user && args[1] === pass) send(`${tag} OK LOGIN completed\r\n`);
          else send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
          return;
        case "NOOP":
          send(`${tag} OK NOOP completed\r\n`);
          return;
        case "LIST":
          send(`* LIST (\\HasNoChildren) "/" INBOX\r\n${tag} OK LIST completed\r\n`);
          return;
        case "SELECT":
        case "EXAMINE": {
          selected = true;
          const next = (sorted.at(-1)?.uid ?? 0) + 1;
          send(
            "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n" +
              `* ${sorted.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 7] UIDs valid\r\n* OK [UIDNEXT ${next}] Predicted next UID\r\n` +
              `${tag} OK [${cmd === "EXAMINE" ? "READ-ONLY" : "READ-WRITE"}] ${cmd} completed\r\n`,
          );
          return;
        }
        case "SEARCH": {
          if (!selected) return send(`${tag} BAD no mailbox\r\n`);
          const i = args.findIndex((a) => a.toUpperCase() === "SINCE");
          const since = i >= 0 ? parseSinceDate(args[i + 1]) : null;
          const hits = sorted
            .filter((m) => since === null || Date.UTC(m.internalDate.getUTCFullYear(), m.internalDate.getUTCMonth(), m.internalDate.getUTCDate()) >= since)
            .map((m) => (uidMode ? m.uid : sorted.indexOf(m) + 1));
          send(`* SEARCH${hits.length ? " " + hits.join(" ") : ""}\r\n${tag} OK SEARCH completed\r\n`);
          return;
        }
        case "FETCH": {
          if (!selected || !uidMode) return send(`${tag} BAD only UID FETCH\r\n`);
          const set = args[0];
          const items = String(args[1] ?? "").replace(/^\(|\)$/g, "");
          const maxUid = sorted.at(-1)?.uid ?? 0;
          let out = "";
          sorted.forEach((m, idx) => {
            if (!inSet(set, m.uid, maxUid)) return;
            const parts = [`UID ${m.uid}`];
            if (/\bINTERNALDATE\b/i.test(items)) parts.push(`INTERNALDATE "${imapDate(m.internalDate)}"`);
            if (/\bFLAGS\b/i.test(items)) parts.push("FLAGS ()");
            for (const [, section] of items.matchAll(/BODY(?:\.PEEK)?\[([^\]]*)\]/gi)) {
              const src = Buffer.from(m.source);
              let data = src;
              if (section.toUpperCase() === "HEADER") {
                const end = src.indexOf("\r\n\r\n");
                data = end === -1 ? src : src.subarray(0, end + 4);
              } else if (section !== "") continue;
              parts.push(`BODY[${section}] {${data.length}}\r\n${data.toString("binary")}`);
            }
            out += `* ${idx + 1} FETCH (${parts.join(" ")})\r\n`;
          });
          send(Buffer.from(out + `${tag} OK FETCH completed\r\n`, "binary"));
          return;
        }
        case "CLOSE":
        case "UNSELECT":
          selected = false;
          send(`${tag} OK ${cmd} completed\r\n`);
          return;
        case "LOGOUT":
          send(`* BYE logging out\r\n${tag} OK LOGOUT completed\r\n`);
          sock.end();
          return;
        default:
          send(`${tag} NO ${cmd} is not offered here\r\n`);
      }
    };

    let pendingLine = "";
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (pendingLiteral > 0) {
          if (buf.length < pendingLiteral) return;
          pendingLine += buf.subarray(0, pendingLiteral).toString("binary");
          buf = buf.subarray(pendingLiteral);
          pendingLiteral = 0;
        }
        const nl = buf.indexOf("\r\n");
        if (nl === -1) return;
        const piece = buf.subarray(0, nl).toString("binary");
        buf = buf.subarray(nl + 2);
        const lit = /\{(\d+)(\+?)\}$/.exec(piece);
        if (lit) {
          pendingLine += piece + "\r\n";
          pendingLiteral = Number(lit[1]);
          if (!lit[2]) send("+ go ahead\r\n");
          continue;
        }
        const line = pendingLine + piece;
        pendingLine = "";
        handle(line);
      }
    });
    sock.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    commands,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
