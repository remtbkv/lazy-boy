// `approver.mjs --fake`: the fake API (over HTTP), mailbox and allowlist, seeded with one request
// at each point of the flow, in a throwaway home that close() removes. Nothing real is reached.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apiClient } from "../approver.mjs";
import { startFakeApi } from "./api.mjs";
import { createFakeMail } from "./mail.mjs";
import { createFakeDriver } from "./spotify-allowlist.mjs";

export const SEED = [
  { id: "f1", name: "Fake Friend One", email: "f1@example.invalid", state: "pending" }, // no reply yet
  { id: "f2", name: "Fake Friend Two", email: "f2@example.invalid", state: "pending" }, // Rem: ok
  { id: "f3", name: "Fake Friend Three", email: "f3@example.invalid", state: "pending" }, // Rem: no
  { id: "f4", name: "Fake Friend Four", email: "f4@example.invalid", state: "rem_ok" }, // a pass died before the add
  { id: "f5", name: "Fake Friend Five", email: "f5@example.invalid", state: "allowlisted" }, // died before approve
];

export async function startFakeRig({ channel = "email" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lazyboy-approver-fake-"));
  const server = await startFakeApi({ requests: SEED, revoked: true, channel });
  const mail = createFakeMail({
    decisions: [
      { id: "f2", decision: "ok", messageId: "<reply-f2@fake>" },
      { id: "f3", decision: "no", messageId: "<reply-f3@fake>" },
    ],
  });
  const driver = createFakeDriver({ entries: [{ name: "Fake Friend Five", email: "f5@example.invalid" }] });
  return {
    home,
    server,
    api: apiClient({ appUrl: server.url, secret: server.secret }),
    mail,
    driver,
    async close() {
      await server.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}
