// A page's own calls carry the uid it was rendered for (src/lib/tab-user.ts). These build what a page of
// `uid`, the owner unless said otherwise, sends: a POST from one of its fetchers, and Log out's form.
import { pageUserHeader } from "@/lib/user-storage";

const owner = () => process.env.OWNER_UID as string;

export function pagePost(path = "/api/sync", uid = owner()): Request {
  return new Request(`http://127.0.0.1:3000${path}`, { method: "POST", headers: pageUserHeader(uid) });
}

export function logoutForm(uid = owner()): FormData {
  const f = new FormData();
  f.set("uid", uid);
  return f;
}
