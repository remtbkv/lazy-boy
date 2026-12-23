// Lane 71796 (lane 71780's section 7, A2): under the default push channel the approver's secret
// cannot approve or decline a request, nor list the requests still waiting for Rem (their names and
// e-mails); it lists and finishes only what Rem approved on /admin/requests. APPROVAL_CHANNEL=email
// gives the secret Rem's decision back (lane71775-approver-api.test.ts pins that channel).
import { createClient, type Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUserFiles } from "./user-dbs";
import { REQUEST_STATES } from "@/lib/request-states";

const SECRET = "approver-test-secret-0123456789abcdef";
let app: Client;

beforeEach(async () => {
  useUserFiles();
  vi.stubEnv("APPROVER_SECRET", SECRET);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("APPROVAL_CHANNEL", "");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await (await import("@/lib/app-db")).seatsHeld();
  app = createClient({ url: process.env.APP_DATABASE_URL as string, intMode: "number" });
});
afterEach(() => {
  app.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const headers = { "x-approver-secret": SECRET };
const get = async (state: string) =>
  (await import("@/app/api/admin/requests/route")).GET(new Request(`https://lazy.example/api/admin/requests?state=${state}`, { headers }));
const post = async (id: string, action: string) =>
  (await import("@/app/api/admin/requests/[id]/route")).POST(
    new Request(`https://lazy.example/api/admin/requests/${id}`, {
      method: "POST",
      body: JSON.stringify({ action }),
      headers: { "content-type": "application/json", ...headers },
    }),
    { params: Promise.resolve({ id }) },
  );

let n = 0;
async function seed(status: string): Promise<string> {
  const id = `abcdefghij${"abcdefghijklmnopqrstuvwxyz"[n++]}a`;
  await app.execute({
    sql: `INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version)
          VALUES (:id, :email, 'Stranger', :status, 1, 1, 'v1')`,
    args: { id, email: `${id}@example.test`, status },
  });
  return id;
}
const statusOf = async (id: string) => (await app.execute({ sql: "SELECT status FROM requests WHERE id = :id", args: { id } })).rows[0]?.status;

describe("the push channel (default): the secret carries no decision of Rem's", () => {
  it("rem_ok and reject answer 403 in every state and move nothing", async () => {
    for (const s of REQUEST_STATES) {
      const id = await seed(s);
      for (const a of ["rem_ok", "reject"]) {
        const r = await post(id, a);
        expect(r.status, `${s} ${a}`).toBe(403);
        expect(await r.json()).toEqual({ error: "Rem decides on /admin/requests" });
      }
      expect(await statusOf(id), s).toBe(s);
    }
  });

  it("lists only rem_ok, allowlisted and allowlist_blocked; pending, rejected, approved and claimed answer 403 without a name or e-mail", async () => {
    const ids: Record<string, string> = {};
    for (const s of REQUEST_STATES) ids[s] = await seed(s);
    for (const s of REQUEST_STATES) {
      const r = await get(s);
      const text = await r.text();
      if (["rem_ok", "allowlisted", "allowlist_blocked"].includes(s)) {
        expect(r.status, s).toBe(200);
        expect(JSON.parse(text).map((x: { id: string }) => x.id), s).toEqual([ids[s]]);
      } else {
        expect(r.status, s).toBe(403);
        expect(text, s).not.toContain("example.test");
        expect(text, s).not.toContain("Stranger");
      }
    }
  });

  it("the approver's own moves still work: allowlisted and allowlist_blocked from rem_ok", async () => {
    const a = await seed("rem_ok");
    const b = await seed("rem_ok");
    expect((await post(a, "allowlisted")).status).toBe(200);
    expect((await post(b, "allowlist_blocked")).status).toBe(200);
    expect(await statusOf(a)).toBe("allowlisted");
    expect(await statusOf(b)).toBe("allowlist_blocked");
  });

  it("APPROVAL_CHANNEL=email gives the secret rem_ok and the pending list back", async () => {
    vi.stubEnv("APPROVAL_CHANNEL", "email");
    const id = await seed("pending");
    expect((await get("pending")).status).toBe(200);
    expect((await post(id, "rem_ok")).status).toBe(200);
    expect(await statusOf(id)).toBe("rem_ok");
  });
});
