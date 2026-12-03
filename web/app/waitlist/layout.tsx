import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";

// Older invite links still land here. Point merchants coming from search to /register.
export const metadata: Metadata = pageMetadata({
  noindex: true,
  title: "Referral rewards for your business",
  description:
    "Run a business in Kenya? Register on Ubu-Tangaza to reward customer referrals, or leave your details and we’ll get in touch.",
  path: "/waitlist",
});

export default function WaitlistLayout({ children }: { children: React.ReactNode }) {
  return children;
}
