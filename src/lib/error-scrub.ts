// What a server-error row may keep of an error's message (lane 71737 F4). instrumentation.ts files
// the row with no user, so /usage lists it for the admin, the backups keep it and no deletion
// reaches it: /privacy says server errors are "logged by page and message, with no account's ID".
// A message can still name someone: a uid or its database name (db.ts), a playlist, track or
// account id or a typed search inside a Spotify path (spotify/client.ts), an e-mail, or text a
// store answered with. Each such shape becomes `[id]` before the write. Pure, no imports.

const RULES: [RegExp, string][] = [
  // An e-mail address, first, so its local part is not half-matched by a rule below.
  [/[^\s@<>()"']+@[^\s@<>()"']+\.[A-Za-z]{2,}/g, "[id]"],
  // A query string: a typed search, an offset cursor, a market. Everything after `?` up to a space.
  [/\?[^\s"']*/g, "?[id]"],
  // A Spotify account id in a /users/ path: a username of any shape, not only 22 characters.
  [/\/users\/[^\s/?"']+/g, "/users/[id]"],
  // A user's database name, a restored one's `-r<N>` included.
  [/\blb-u-[a-z2-7]{12}(?:-r\d+)?\b/g, "[id]"],
  // A 22-character Spotify id (playlist, track, album, artist, a spotify: URI's tail).
  [/\b[A-Za-z0-9]{22}\b/g, "[id]"],
  // A bare uid or store epoch: 12 base32 characters. This also hides an ordinary 12-letter word
  // ("successfully"), which costs the reader a word, never a person's id.
  [/\b[a-z2-7]{12}\b/g, "[id]"],
];

/** The message with every shape that can name a person or their content replaced by `[id]`. */
export function scrubErrorMessage(message: string): string {
  let out = message;
  for (const [re, to] of RULES) out = out.replace(re, to);
  return out;
}
