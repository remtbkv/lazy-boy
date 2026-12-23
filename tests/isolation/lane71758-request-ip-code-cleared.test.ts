// Land 71758: /privacy says the code made from a requester's IP address (requests.client_key, lane
// 71760 F2) is kept only while the request waits for Rem. invite.mjs --approve clears it and
// --decline deletes the row, but the approver's moves (lane 71775's API and lane 71796's admin page)
// kept it on an approved or a declined request. Pins: the approval and a decline clear it; a step that
// still waits (rem_ok, allowlisted) keeps it, so the client's one-waiting-request rule still holds.
import { createClient, type Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUserFiles } from "./user-dbs";

vi.setConfig({ testTimeout: 120_000 });

const SECRET = "approver-test-secret-0123456789abcdef";
const NOW = Date.now();
let app: Client;

beforeEach(async () => {
  useUserFiles();
  vi.stubEnv("APPROVER_SECRET", SECRET);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("APPROVAL_CHANNEL", "email");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await (await import("@/lib/app-db")).seatsHeld(); // the production open creates the schema
  app = createClient({ url: process.env.APP_DATABASE_URL as string, intMode: "number" });
});
afterEach(() => {
  app.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function post(id: string, action: string): Promise<Response> {
  const { POST } = await import("@/app/api/admin/requests/[id]/route");
  return POST(
    new Request(`https://lazy.example/api/admin/requests/${id}`, {
      method: "POST",
      body: JSON.stringify({ action }),
      headers: { "content-type": "application/json", "x-approver-secret": SECRET },
    }),
    { params: Promise.resolve({ id }) },
  );
}

async function seed(id: string) {
  await app.execute({
    sql: `INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version, client_key)
          VALUES (:id, :email, 'Friend', 'pending', :at, :at, 'v1', :ck)`,
    args: { id, email: `${id}@example.test`, at: NOW - 1_000, ck: `ck-${id}` },
  });
}
const row = async (id: string) =>
  (await app.execute({ sql: "SELECT status, client_key FROM requests WHERE id = :id", args: { id } })).rows[0];

describe("the IP code goes when the request stops waiting", () => {
  it("approved through rem_ok and allowlisted: kept while it waits, cleared at the approval", async () => {
    const id = "aaaaaaaaaaaa";
    await seed(id);
    expect((await post(id, "rem_ok")).status).toBe(200);
    expect(await row(id)).toEqual({ status: "rem_ok", client_key: `ck-${id}` });
    expect((await post(id, "allowlisted")).status).toBe(200);
    expect(await row(id)).toEqual({ status: "allowlisted", client_key: `ck-${id}` });
    expect((await post(id, "approve")).status).toBe(200);
    expect(await row(id)).toEqual({ status: "approved", client_key: null });
  });

  it("declined, from pending or from rem_ok: cleared", async () => {
    await seed("bbbbbbbbbbbb");
    expect((await post("bbbbbbbbbbbb", "reject")).status).toBe(200);
    expect(await row("bbbbbbbbbbbb")).toEqual({ status: "rejected", client_key: null });
    await seed("cccccccccccc");
    expect((await post("cccccccccccc", "rem_ok")).status).toBe(200);
    expect((await post("cccccccccccc", "reject")).status).toBe(200);
    expect(await row("cccccccccccc")).toEqual({ status: "rejected", client_key: null });
  });
});
