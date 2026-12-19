// A local stand-in for the Spotify dashboard's User Management tab, built to spotify-allowlist.mjs's
// SELECTORS, for its tests (lane 71775). It renders the list from a script after a fetch, as a
// single-page app does, keeps the users in memory, refuses a sixth user with an alert, confirms a
// removal in a dialog, and answers a browser without the login cookie with a login page. Modes put
// a captcha or another tab where the list should be. Never contacts anything; 127.0.0.1 only.
import http from "node:http";

export const APP_PATH = "/dashboard/testapp/users";
export const LOGIN_COOKIE = { name: "sp_dc", value: "good" };

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>${body}</body></html>`;

const USERS_PAGE = page(
  "Lazy Boy | Spotify for Developers",
  `<nav role="tablist"><a role="tab" href="/dashboard/testapp/settings">Basic Information</a>
   <a role="tab" aria-selected="true" href="${APP_PATH}">User Management</a></nav>
   <main id="app">Loading…</main>
   <script>
   const esc = (s) => String(s).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
   async function load() {
     const users = await (await fetch("/api/users")).json();
     await new Promise((r) => setTimeout(r, 150));
     document.getElementById("app").innerHTML =
       '<h2>User Management</h2>' +
       '<form id="add"><label>Full Name <input name="name"></label><label>Email <input name="email"></label>' +
       '<button type="submit">Add user</button></form><div id="err"></div>' +
       '<table><tbody>' + users.map((u) =>
         '<tr data-testid="user-row"><td data-testid="user-name">' + esc(u.name) + '</td><td data-testid="user-email">' +
         esc(u.email) + '</td><td><button type="button" data-email="' + esc(u.email) + '">Remove</button></td></tr>').join("") +
       '</tbody></table><div id="dlg"></div>';
     document.getElementById("add").addEventListener("submit", async (e) => {
       e.preventDefault();
       const f = e.target;
       const r = await fetch("/api/users", { method: "POST", headers: { "content-type": "application/json" },
         body: JSON.stringify({ name: f.name.value, email: f.email.value }) });
       if (!r.ok) { document.getElementById("err").innerHTML = '<p role="alert">' + esc(await r.text()) + '</p>'; return; }
       await load();
     });
     for (const b of document.querySelectorAll("button[data-email]")) {
       b.addEventListener("click", () => {
         document.getElementById("dlg").innerHTML =
           '<div role="dialog"><p>Remove access for ' + esc(b.dataset.email) + '?</p><button type="button">Remove</button></div>';
         document.querySelector('[role="dialog"] button').addEventListener("click", async () => {
           await fetch("/api/users?email=" + encodeURIComponent(b.dataset.email), { method: "DELETE" });
           await load();
         });
       });
     }
   }
   load();
   </script>`,
);

/** Start the fake on 127.0.0.1:<random>. `state.users` is the list; `state.mode` is "ok", "captcha"
 *  or "otherTab"; `state.serverCap` refuses adds past it (default 5); `state.calls` counts writes. */
export async function startFakeDashboard(users = []) {
  const state = { users: [...users], mode: "ok", serverCap: 5, calls: { add: 0, remove: 0 }, refreshes: 0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const loggedIn = (req.headers.cookie ?? "").split(/;\s*/).includes(`${LOGIN_COOKIE.name}=${LOGIN_COOKIE.value}`);
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
      res.end(body);
    };
    const body = async () => {
      let s = "";
      for await (const c of req) s += c;
      return s;
    };
    if (url.pathname === "/login") return send(200, page("Log in to Spotify", "<h1>Log in to Spotify</h1><input name=username>"));
    if (url.pathname === "/dashboard/testapp/settings") return send(200, page("Lazy Boy | Spotify for Developers", "<h2>Basic Information</h2>"));
    if (!loggedIn) {
      if (url.pathname.startsWith("/api/")) return send(401, "log in");
      return send(302, "", { location: `/login?continue=${encodeURIComponent(url.pathname)}` });
    }
    if (url.pathname === APP_PATH) {
      if (state.mode === "captcha") return send(200, page("Verify you are human", "<h1>Verify you are human</h1><input type=checkbox>"));
      if (state.mode === "otherTab") return send(302, "", { location: "/dashboard/testapp/settings" });
      state.refreshes++;
      return send(200, USERS_PAGE, { "set-cookie": `sp_rt=r${state.refreshes}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600` });
    }
    if (url.pathname === "/api/users" && req.method === "GET") {
      return send(200, JSON.stringify(state.users), { "content-type": "application/json" });
    }
    if (url.pathname === "/api/users" && req.method === "POST") {
      state.calls.add++;
      const u = JSON.parse(await body());
      if (state.users.length >= state.serverCap) return send(400, "You have reached the maximum number of users for this app.");
      if (state.users.some((x) => x.email.toLowerCase() === String(u.email).toLowerCase())) return send(400, "This user already exists.");
      state.users.push({ name: u.name, email: u.email });
      return send(200, "{}", { "content-type": "application/json" });
    }
    if (url.pathname === "/api/users" && req.method === "DELETE") {
      state.calls.remove++;
      const email = (url.searchParams.get("email") ?? "").toLowerCase();
      state.users = state.users.filter((x) => x.email.toLowerCase() !== email);
      return send(200, "{}", { "content-type": "application/json" });
    }
    return send(404, page("Not found", "<h1>404</h1>"));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { state, origin, url: `${origin}${APP_PATH}`, close: () => new Promise((r) => server.close(r)) };
}
