import type { Metadata } from "next";
import { Figtree, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Toaster } from "@/components/ui/sonner";
import { shell } from "@/lib/copy/shell";

// Figtree — the app's sans (not a Spotify typeface: Developer Policy,
// Visual Differentiation).
const fontSans = Figtree({
  variable: "--font-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: shell("SH1"),
  description: shell("SH2"),
  // `apple` is named here because Next adds file-based icons (src/app/apple-icon.png) only when no
  // layout sets `icons`; iOS's Add to Home Screen reads this link, not the manifest's SVG.
  icons: { icon: "/icon.svg", apple: { url: "/apple-icon.png", sizes: "180x180", type: "image/png" } },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`dark ${fontSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      {/* Chrome is non-selectable by default; content (song/playlist names) opts
          back in with `select-text` so it can still be copied. */}
      <body className="flex min-h-full select-none flex-col">
        {/* Canonicalize the host to the loopback IP before anything renders. Spotify's
            OAuth round-trip is pinned to 127.0.0.1, and browser cookies are per-host
            (localhost ≠ 127.0.0.1), so starting on localhost breaks sign-in. A server
            redirect can't fix it (Next's dev server treats the two as one origin and just
            loops), but the browser distinguishes them — so we bounce localhost → 127.0.0.1
            here, client-side. No-ops on 127.0.0.1 and on the deployed domain. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "if(location.hostname==='localhost'){location.replace('http://127.0.0.1'+(location.port?':'+location.port:'')+location.pathname+location.search+location.hash)}",
          }}
        />
        {children}
        {/* Subtle toasts: neutral, centered, low on the screen — sitting
            just above the bottom search pill (from sm up 20–60px from the bottom; phones
            10.2–58.2px plus the safe area, at den.css's 85% root under 640px) with a small
            gap, so it lands in the same spot on every page. Sonner uses mobileOffset
            instead of offset at 600px and below. It is px plus the safe area because the
            pill's 48px height does not scale with rem and sonner adds no inset, and it
            names the bottom only: a string would set left and right too and narrow every
            phone toast. Between 601 and 639px sonner takes the desktop offset while den.css's
            85% root and the phone pill still hold, so 6rem is 81.6px against the pill top at
            58.2px plus the safe area: the desktop offset is the larger of 6rem and the phone
            form, which stays 96px from 640px up with an inset up to 24px. It names the bottom
            only; sonner reads no other side for a bottom-center toast above 600px. */}
        <Toaster
          position="bottom-center"
          offset={{ bottom: "max(6rem, calc(env(safe-area-inset-bottom) + 72px))" }}
          mobileOffset={{ bottom: "calc(env(safe-area-inset-bottom) + 72px)" }}
        />
      </body>
    </html>
  );
}
