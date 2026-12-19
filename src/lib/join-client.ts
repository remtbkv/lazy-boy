// The request form's per-client limit (71724 F2): one waiting request per client, so one visitor
// cannot fill the app-wide queue (app-db.ts JOIN_PENDING_CAP) and lock every friend out of the form.
// A client is the network a request came from, read from the first X-Forwarded-For entry: an IPv4
// address whole, an IPv6 address by its /64 (a household or a phone holds a whole /64). A client
// that can forge that header gets around this limit, and only this one: the app-wide caps still hold.
//
// The app database keeps a keyed hash, never the address: an HMAC under a key derived from
// AUTH_SECRET for this purpose alone, so the 2^32 IPv4 addresses cannot be hashed through to find
// one. Null when there is no usable address or no secret: no per-client limit then.
import { createHmac, hkdfSync } from "node:crypto";
import { isIP } from "node:net";

/** The network an address belongs to for the limit: `4:<a.b.c.d>` or `6:<first four groups>`. */
export function clientNetwork(forwardedFor: string | null): string | null {
  let a = (forwardedFor ?? "").split(",")[0].trim();
  if (a.startsWith("[")) a = a.slice(1, a.indexOf("]")); // [v6]:port
  else if (/^[0-9.]+:[0-9]+$/.test(a)) a = a.slice(0, a.indexOf(":")); // v4:port
  a = a.replace(/%.*$/, ""); // a v6 zone
  const mapped = /^::ffff:([0-9.]+)$/i.exec(a);
  if (mapped) a = mapped[1];
  const kind = isIP(a);
  if (kind === 4) return `4:${a.split(".").map(Number).join(".")}`;
  if (kind !== 6) return null;
  const [l, r] = a.split("::"); // isIP allows at most one
  const left = l ? l.split(":") : [];
  const right = r === undefined ? [] : r ? r.split(":") : [];
  // An embedded IPv4 tail (64:ff9b::1.2.3.4) is two groups.
  const side = right.length ? right : left;
  if (side.length && side[side.length - 1].includes(".")) side.splice(side.length - 1, 1, "0", "0");
  const groups = [...left, ...Array<string>(r === undefined ? 0 : 8 - left.length - right.length).fill("0"), ...right];
  return `6:${groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(":")}`;
}

/** What requests.client_key stores for a request's X-Forwarded-For, or null. */
export function joinClientKey(forwardedFor: string | null, secret = process.env.AUTH_SECRET): string | null {
  const net = clientNetwork(forwardedFor);
  if (!net || !secret) return null;
  const key = Buffer.from(hkdfSync("sha256", secret, "", "lazyboy:join-client:v1", 32));
  return createHmac("sha256", key).update(net).digest("base64url").slice(0, 22);
}
