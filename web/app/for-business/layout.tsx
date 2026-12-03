import type { Metadata } from "next";
import { privateMetadata } from "@/lib/seo";

// Recruiters share /register. Keep this QR and sharing tool out of search results.
export const metadata: Metadata = privateMetadata("Invite a business");

export default function ForBusinessLayout({ children }: { children: React.ReactNode }) {
  return children;
}
