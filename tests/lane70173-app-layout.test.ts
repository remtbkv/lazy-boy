// Lane 70173 (hand-mutant pass over the page loaders). The (app) layout at 10067ca is invoked by
// the authz registry for its gate only: no test held what it renders past the gate. It renders
// nothing on a `localhost` host (the root layout's canonicalizer jumps to 127.0.0.1) and the
// chrome everywhere else, hands the gated uid to UserProvider (every per-user browser storage
// name is built from it, multi-user PLAN §6.2 layer 6), and names the reader "You" when the
// session has no name. Each case names the mutant it kills.
//
// The real AppLayout with the gate, auth() and headers() mocked. The layout is not rendered: the
// test reads the props it hands to UserProvider and DenChrome.
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const state = vi.hoisted(() => ({
  host: "127.0.0.1:3000",
  name: "Rem Turatbekov" as string | null,
  image: null as string | null,
}));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: state.host }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa", admin: true }) }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { name: state.name, image: state.image } }) }));

type El = ReactElement<Record<string, unknown> & { children?: unknown }>;
function all(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) {
    for (const n of node) all(n, out);
    return out;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const el = node as El;
  out.push(el);
  all(el.props?.children, out);
  return out;
}
const named = (root: unknown, name: string) =>
  all(root).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === name);

// Lane 70468 (finding 70421-1): imported once here, after the mocks, so the first case no longer
// pays the layout graph's cold transform inside its 15 s.
const { default: AppLayout } = await import("@/app/(app)/layout");
async function layout() {
  return AppLayout({ children: null });
}

describe("70173: the (app) layout's chrome", () => {
  afterEach(() => {
    state.host = "127.0.0.1:3000";
    state.name = "Rem Turatbekov";
    state.image = null;
  });

  it("on 127.0.0.1 it renders the chrome with the gated uid for the browser (L1, L3)", async () => {
    const root = await layout();
    const provider = named(root, "UserProvider");
    console.log(`[70173 layout] rendered=${root !== null} uid=${provider?.props.uid} name=${named(root, "DenChrome")?.props.name}`);
    expect(root).not.toBeNull();
    expect(provider?.props.uid).toBe("aaaaaaaaaaaa");
    expect(named(root, "DenChrome")?.props.name).toBe("Rem Turatbekov");
  });

  // Lane 70337: a control no L1-L3 mutant reaches (the localhost case below goes red on L1,
  // which inverts the host check).
  it("control: the layout loads under these mocks with its viewport", async () => {
    const mod = await import("@/app/(app)/layout");
    expect(typeof mod.default).toBe("function");
    expect(mod.viewport).toEqual({
      themeColor: "#0b0b0e",
      viewportFit: "cover",
      interactiveWidget: "resizes-content",
    });
  });

  it("on localhost it renders nothing (L1)", async () => {
    state.host = "localhost:3000";
    expect(await layout()).toBeNull();
  });

  it("a session with no name is called You (L2)", async () => {
    state.name = null;
    const root = await layout();
    expect(named(root, "DenChrome")?.props.name).toBe(copy("SH6"));
  });

  // Lane 70468 (finding 70421-4): the avatar picture DenChrome shows. Red on H8 (layout.tsx's
  // `const image = session?.user?.image ?? null;` as `const image = null;`).
  it("the session's image is DenChrome's image, and null when the session has none (H8)", async () => {
    state.image = "https://i.scdn.co/image/ab6775700000ee85test70468";
    expect(named(await layout(), "DenChrome")?.props.image).toBe("https://i.scdn.co/image/ab6775700000ee85test70468");
    state.image = null;
    expect(named(await layout(), "DenChrome")?.props.image).toBeNull();
  });
});
