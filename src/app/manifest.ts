import type { MetadataRoute } from "next";
import { shell } from "@/lib/copy/shell";

// The web manifest (lane 71782's For Rem item 2). Safari deletes a site's browser storage,
// IndexedDB included, after seven days of use without a visit, and a web app added to the
// home screen keeps its own count (docs/multi-user/PLAN.md §9.1). Installed with this
// manifest, Lazy Boy opens standalone at /home and its IndexedDB copy of the search set
// survives a friend's weekly gap, so the open stays a repeat visit. Next serves this at
// /manifest.webmanifest and links it from every page's <head>. It carries no user data.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: shell("SH1"),
    short_name: shell("SH1"),
    description: shell("SH2"),
    start_url: "/home",
    scope: "/",
    display: "standalone",
    background_color: "#0a0a0c",
    theme_color: "#0a0a0c",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
  };
}
