import type { Metadata } from "next";
import { legal } from "@/lib/copy/legal";

export const metadata: Metadata = { title: legal("LG56") };

// The page is text.tsx: browser code (the wording editor's frame) cannot load a file that exports metadata.
export { TermsPage as default } from "./text";
