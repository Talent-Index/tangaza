"use client";

import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { useToast } from "@/components/toast";
import { Button, Card, Spinner } from "@/components/ui";

type ShareLink = {
  url: string;
  clickCount: number;
  joinCount: number;
};

/**
 * Your personal /s/XXXX link for a campaign. Send this to the person you are
 * referring — clicks and joins through it are credited to you automatically.
 */
export function CampaignShareCard({
  slug,
  address,
}: {
  slug: string;
  address: string;
}) {
  const { success, error: toastError } = useToast();
  const [link, setLink] = useState<ShareLink | null>(null);
  // A failed mint used to render nothing at all — no spinner, no error, no retry. On a
  // patchy connection the member got through sign-in and join and then found a blank
  // space where their link should be, with nothing on screen saying anything was
  // missing, so they had no reason to reload. Some of them copy the plain campaign link
  // from the sidebar instead, and a friend who joins through that is credited to nobody.
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    (async () => {
      try {
        const res = await fetch("/api/campaigns/share", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ slug, address }),
        });
        if (!res.ok) throw new Error(`share link failed (${res.status})`);
        const json = (await res.json()) as ShareLink;
        if (!cancelled) setLink(json);
      } catch {
        // Minting is idempotent (store.getOrCreateShareLink returns the same code for
        // the same campaign and sharer), so retrying costs nothing and loses no clicks.
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slug, address, attempt]);

  if (!link) {
    return (
      <div role="status">
        {failed ? (
          <>
            <p className="text-sm font-semibold">Your personal link didn&rsquo;t load</p>
            <p className="mt-1 text-xs leading-relaxed text-mist-500">
              Without it, a friend who joins is not counted to you. Check your connection
              and try again.
            </p>
            <Button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              className="mt-3 w-full sm:w-auto"
            >
              Try again
            </Button>
          </>
        ) : (
          <p className="flex items-center gap-2 text-sm text-mist-400">
            <Spinner className="size-4" /> Getting your personal link…
          </p>
        )}
      </div>
    );
  }

  async function share(url: string) {
    try {
      await navigator.share({
        title: "Join me on this campaign",
        text: "Open my link to join — it credits me when you do.",
        url,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      toastError("Could not share the link. Try copying it instead.");
    }
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      success("Personal link copied");
    } catch {
      toastError("Could not copy the link");
    }
  }

  return (
    <Card className="border-crimson-500/30 bg-crimson-500/5">
      <p className="font-bold">Your referral link</p>
      <p className="mt-1 text-sm leading-relaxed text-mist-400">
        Share this link with friends to track clicks and joins. No referral code needed.
      </p>
      <div className="mt-3 flex items-center gap-2 rounded-xl border border-ink-600 bg-ink-900 py-1 pr-1 pl-3">
        <code className="min-w-0 flex-1 text-xs text-mist-300 select-all [overflow-wrap:anywhere]">
          {link.url.replace(/^https?:\/\//, "")}
        </code>
        <button
          type="button"
          onClick={() => copy(link.url)}
          aria-label="Copy referral link"
          title="Copy referral link"
          className="grid size-11 shrink-0 place-items-center rounded-lg bg-gold/15 text-gold-text transition hover:bg-gold/25"
        >
          <Icon name="copy" className="size-5" />
        </button>
      </div>
      {typeof navigator.share === "function" ? (
        <Button variant="ghost" className="mt-3 w-full" onClick={() => share(link.url)}>
          <Icon name="send" /> Share link
        </Button>
      ) : null}
      <dl className="mt-4 grid grid-cols-2 divide-x divide-ink-700 text-center">
        <div>
          <dt className="text-xs text-mist-400">Link clicks</dt>
          <dd className="tabular text-xl font-bold">{link.clickCount}</dd>
        </div>
        <div>
          <dt className="text-xs text-mist-400">Joined through you</dt>
          <dd className="tabular text-xl font-bold">{link.joinCount}</dd>
        </div>
      </dl>
    </Card>
  );
}

/**
 * Shown on Submit when the engagement is a referral: no code field — point people
 * at their campaign share link instead.
 */
export function ReferralShareGuide({
  campaignSlug,
  address,
}: {
  campaignSlug?: string | null;
  address?: string;
}) {
  return (
    <div className="space-y-3">
      <div>
        <p className="text-xs font-semibold uppercase tracking-[0.14em] text-mist-500">
          How referrals work
        </p>
        <p className="mt-2 text-sm leading-relaxed text-mist-400">
          Share your personal campaign link with the person you are bringing. The app
          mints a short <span className="tabular text-mist-300">/s/XXXX</span> link for
          you and tracks clicks and joins automatically — there is nothing to type here.
        </p>
      </div>

      {campaignSlug && address ? (
        <CampaignShareCard key={`${campaignSlug}:${address}`} slug={campaignSlug} address={address} />
      ) : (
        <Card className="bg-ink-850/60">
          <p className="text-sm text-mist-400">
            Open a campaign under <span className="text-mist-300">Happening now</span>,
            join it, then use <span className="text-mist-300">Your referral link</span> to
            send your personal link to who you are referring.
          </p>
          <Button href="/" variant="ghost" className="mt-3 w-full sm:w-auto">
            Find a campaign
          </Button>
        </Card>
      )}

      <p className="text-xs text-mist-500">
        In the note below, add their name so the business knows who you brought.
      </p>
    </div>
  );
}
