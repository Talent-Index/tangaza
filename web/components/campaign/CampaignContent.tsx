"use client";

import Link from "next/link";
import { BusinessLogo } from "@/components/BusinessLogo";
import { CampaignShareCard } from "@/components/customer/CampaignShareCard";
import { SignIn } from "@/components/customer/SignIn";
import { GoalProgress } from "@/components/goal/GoalProgress";
import { Icon } from "@/components/icons";
import { useToast } from "@/components/toast";
import { Button, ErrorNote, Pill } from "@/components/ui";
import { addressUrl } from "@/lib/chain";
import { CONTRACT_ADDRESS } from "@/lib/client";
import { goalSentence, isCampaignPast, isCampaignUpcoming } from "@/lib/campaigns";
import { shortAddress } from "@/lib/format";
import type { CampaignWithOrg } from "@/lib/hooks";
import { PROOF_KINDS, formatReward, type EngagementType } from "@/lib/types";

/**
 * Campaign dates are shown on Kenyan time, the clock the businesses run on. Fixed
 * rather than the viewer's own zone because this page is now rendered on the server
 * first: the server and the browser must print the same day or React re-renders it.
 */
const NAIROBI = "Africa/Nairobi";

const HEADING = "font-serif text-2xl font-semibold tracking-tight sm:text-3xl";
const PANEL = "rounded-2xl border border-ink-700 bg-ink-850";

export interface Tier {
  id: string;
  level: number;
  name: string;
  perk: string;
  icon: string;
  thresholdWeight: number;
  amount?: number;
  currency?: string;
  rewardKind?: string;
  engagementTypeId?: string;
  targetCount?: number;
}

const STEPS = [
  { title: "Join", body: "Sign in with Google, X or email, then join the campaign." },
  { title: "Take part", body: "" },
  { title: "Send proof", body: "Share the link, photo or details the activity asks for." },
  { title: "Hear back", body: "The business reviews your submission. Approved activity brings you closer to a reward." },
];

export interface CampaignContentProps {
  slug: string;
  campaign: CampaignWithOrg;
  joined: boolean;
  /** Signed in, but the answer to "have they joined?" has not arrived for this account yet. */
  checkingJoined?: boolean;
  address?: string;
  /** Every engagement the business has defined (the campaign may count only some). */
  engagements: EngagementType[] | null;
  engagementsLoading: boolean;
  tiers: Tier[] | null;
  joining: boolean;
  error: string | null;
  onJoin: () => void;
}

export function CampaignContent({
  slug,
  campaign: c,
  joined,
  checkingJoined = false,
  address,
  engagements,
  engagementsLoading,
  tiers,
  joining,
  error,
  onJoin: join,
}: CampaignContentProps) {
  // Which of the business's engagements this campaign counts. Falls back to all of
  // them when the org didn't narrow it, which is what an empty list means.
  const all = engagements ?? [];
  const counted = c.engagementTypeIds.length
    ? all.filter((t) => c.engagementTypeIds.includes(t.id))
    : all;
  const typeLabel = (id?: string) => all.find((t) => t.id === id)?.label ?? "activity";
  const closed = isCampaignPast(c);
  const upcoming = isCampaignUpcoming(c);
  const canSubmit = address && joined && !closed;
  const goal = goalSentence(c, c.orgName);
  const fmt = (iso: string) =>
    new Date(iso).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: NAIROBI,
    });

  return (
    <div className="animate-rise [overflow-wrap:anywhere]">
      <header className={`grid items-center gap-7 border-b border-ink-600 pb-8 md:pb-10 ${c.coverUrl ? "md:grid-cols-[1.5fr_1fr] lg:gap-14" : ""}`}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <Pill tone={closed || upcoming ? "neutral" : "good"}>
              <span className="size-1.5 rounded-full bg-current" />
              {closed ? "Closed" : upcoming ? "Upcoming" : "Live"}
            </Pill>
            <div className="flex min-w-0 items-center gap-2">
              <BusinessLogo src={c.orgLogoUrl} className="size-8 shrink-0 rounded-full border border-ink-600 bg-white object-cover" />
              <p className="font-mono text-xs uppercase tracking-[0.13em] text-gold-text">{c.orgName}</p>
            </div>
          </div>
          <h1 className="mt-5 max-w-[22ch] font-serif text-[2.5rem] leading-[1.05] font-semibold tracking-tight text-balance sm:text-5xl lg:text-[3.75rem]">
            {c.title}
          </h1>
          <p className="mt-4 max-w-xl text-base leading-relaxed text-mist-400 lg:text-lg">
            {c.blurb?.trim() ||
              `Take part in ${c.title} and help ${c.orgName} reach more people. Choose an activity below to get started.`}
          </p>
          {c.offerName ? (
            <p className="mt-3 text-sm font-semibold">
              {c.offerUrl && /^https?:\/\//i.test(c.offerUrl) ? (
                <a
                  href={c.offerUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-gold-text underline decoration-gold-line/50 underline-offset-4 hover:decoration-current"
                >
                  Explore {c.offerName} <Icon name="external-link" className="size-3.5 shrink-0" />
                </a>
              ) : <span className="text-mist-400">{c.offerName}</span>}
            </p>
          ) : null}
          <div className="mt-6 flex flex-wrap gap-x-6 gap-y-2 text-sm text-mist-400">
            <span className="inline-flex items-center gap-2">
              <Icon name="calendar" className="size-4 shrink-0 text-gold-text" />
              {c.endsAt ? `${fmt(c.startsAt)} – ${fmt(c.endsAt)}` : `From ${fmt(c.startsAt)}, no end date`}
            </span>
            <span className="inline-flex items-center gap-2">
              <Icon name="user-check" className="size-4 shrink-0 text-gold-text" />
              {c.participantCount} {c.participantCount === 1 ? "person" : "people"} taking part
            </span>
          </div>
          {!closed && (!address || c.coverUrl) ? (
            <a
              href="#take-part"
              className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-full border border-gold-line/60 px-5 text-sm font-bold text-gold-text hover:bg-gold/10 lg:hidden"
            >
              {!address ? "Sign in to take part" : joined ? "Share or submit proof" : "Take part"}
              <span aria-hidden>↓</span>
            </a>
          ) : null}
        </div>
        {c.coverUrl ? <CampaignCover src={c.coverUrl} title={c.title} /> : null}
      </header>

      <div className="mt-8 grid items-start gap-8 lg:mt-10 lg:grid-cols-[minmax(0,1fr)_23rem] lg:gap-12">
        <aside
          id="take-part"
          className={`${PANEL} min-w-0 scroll-mt-6 border-t-4 border-t-gold p-5 shadow-[0_12px_36px_-22px_rgb(77_46_7/0.4)] sm:p-6 lg:sticky lg:top-6 lg:col-start-2 lg:row-start-1`}
        >
          {closed ? (
            <>
              <h2 className={HEADING}>Campaign closed</h2>
              <p className="mt-2 text-sm leading-relaxed text-mist-400">
                Anything you already submitted still counts.
              </p>
              <Button href="/campaigns" className="mt-5 w-full">Find another campaign</Button>
            </>
          ) : !address ? (
            <>
              <h2 className={HEADING}>Sign in to take part</h2>
              <p className="mt-2 mb-5 text-sm leading-relaxed text-mist-400">
                Join the campaign and submit activities for review.
              </p>
              <SignIn embedded />
            </>
          ) : canSubmit ? (
            <>
              <h2 className={`${HEADING} flex items-center gap-3`}>
                <span className="grid size-8 place-items-center rounded-full bg-ok-bg text-ok">
                  <Icon name="check" className="size-5" />
                </span>
                You&rsquo;re in
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-mist-400">
                Your support helps {c.orgName} {goal ? "make progress on this campaign." : "grow through real community support."}
              </p>
              <Button href={`/submit?c=${c.slug}`} className="mt-5 w-full">
                <Icon name="send" /> Submit an activity
              </Button>
              <div className="mt-6 border-t border-dashed border-ink-600 pt-5">
                <CampaignShareCard key={address} slug={slug} address={address} />
              </div>
            </>
          ) : (
            <>
              <h2 className={HEADING}>Ready to take part?</h2>
              <p className="mt-2 text-sm leading-relaxed text-mist-400">
                Join to support {c.orgName}{goal ? " and help move this campaign forward." : " and help the business grow."}
              </p>
              <Button onClick={join} disabled={joining || checkingJoined} className="mt-5 w-full">
                {checkingJoined ? "Checking…" : joining ? "Joining…" : "Join this campaign"}
              </Button>
            </>
          )}
          {error ? (
            <div className="mt-4">
              <ErrorNote>{error}</ErrorNote>
            </div>
          ) : null}
        </aside>

        <div className="min-w-0 space-y-8 lg:col-start-1 lg:row-start-1">
          {goal ? (
            <section className={`${PANEL} p-5`}>
              <h2 className="text-lg font-semibold leading-snug">{goal}</h2>
              <GoalProgress campaign={c} className="mt-3" />
            </section>
          ) : null}

          <section>
            <h2 className={HEADING}>Ways to take part</h2>
            {counted.length === 0 ? (
              <p className={`${PANEL} mt-4 p-5 text-sm text-mist-500`}>
                {engagementsLoading ? "Loading…" : "The business hasn’t set what counts yet. Check back soon."}
              </p>
            ) : (
              <ul className="mt-4 space-y-3">
                {counted.map((t) => {
                  const proof = PROOF_KINDS.find((p) => p.id === t.proofKind)?.label;
                  const body = (
                    <>
                      <span aria-hidden className="grid size-11 shrink-0 place-items-center rounded-xl bg-gold/15 text-xl sm:size-12">
                        {t.icon}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-base font-bold sm:text-lg">{t.label}</span>
                        {t.blurb ? <span className="mt-1 block text-sm leading-relaxed text-mist-400">{t.blurb}</span> : null}
                        <span className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs font-medium text-mist-400">
                          {proof ? (
                            <span className="inline-flex items-center gap-1.5">
                              <Icon name="clipboard" className="size-3.5 shrink-0" /> {proof}
                            </span>
                          ) : null}
                          <span className="rounded-md bg-ink-700/60 px-2 py-1">Counts ×{t.weight}</span>
                        </span>
                      </span>
                    </>
                  );
                  const cls = `${PANEL} flex items-start gap-3 p-4 sm:gap-4 sm:p-5`;
                  return (
                    <li key={t.id}>
                      {canSubmit ? (
                        <Link href={`/submit?c=${c.slug}`} className={`${cls} group transition hover:border-gold-line hover:shadow-sm`}>
                          {body}
                          <Icon name="chevron-right" className="size-5 shrink-0 self-center text-gold-text transition-transform group-hover:translate-x-1" />
                        </Link>
                      ) : (
                        <div className={cls}>{body}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section>
            <h2 className={HEADING}>What you can earn</h2>
            {tiers === null ? null : tiers.length === 0 ? (
              <p className={`${PANEL} mt-4 p-5 text-sm leading-relaxed text-mist-400`}>
                {c.orgName} hasn&rsquo;t published its rewards yet. Everything they approve is still
                recorded, so nothing you do is lost.
              </p>
            ) : (
              <ul className="mt-4 space-y-3">
                {tiers.map((t) => {
                  const reward = t.amount != null || t.rewardKind ? formatReward(t) : null;
                  const requirement = t.engagementTypeId
                    ? `After ${t.targetCount} × ${typeLabel(t.engagementTypeId)}`
                    : `After ${t.thresholdWeight} approved ${t.thresholdWeight === 1 ? "activity" : "activities"}`;
                  return (
                    <li key={t.id} className="flex overflow-hidden rounded-2xl border border-gold-line/40 bg-gold/5">
                      <span aria-hidden className="grid w-16 shrink-0 place-items-center border-r border-dashed border-gold-line/50 bg-gold/15 text-3xl sm:w-24 sm:text-4xl">
                        {t.icon || <Icon name="gift" className="size-7 text-gold-text" />}
                      </span>
                      <div className="min-w-0 flex-1 p-4 sm:p-5">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <h3 className="font-bold sm:text-lg">{t.name}</h3>
                          {reward ? <Pill tone="good">{reward}</Pill> : null}
                        </div>
                        {t.perk ? <p className="mt-1 text-sm text-mist-400">{t.perk}</p> : null}
                        <p className="mt-3 flex items-center gap-2 text-sm font-semibold text-gold-text">
                          <Icon name="gift" className="size-4 shrink-0" /> {requirement}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section>
            <h2 className={HEADING}>How it works</h2>
            <ol className="mt-5">
              {STEPS.map((step, i) => (
                <li key={step.title} className="relative flex gap-4 pb-5 last:pb-0">
                  {i < STEPS.length - 1 ? <span aria-hidden className="absolute top-8 bottom-0 left-4 border-l border-ink-600" /> : null}
                  <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full border border-ink-600 bg-ink-850 font-mono text-sm text-gold-text">
                    {i + 1}
                  </span>
                  <div className="pt-1">
                    <h3 className="font-semibold">{step.title}</h3>
                    {i === 1 ? (
                      <div className="mt-3 space-y-3">
                        {counted.length > 0 ? (
                          <ul className="grid gap-2 sm:grid-cols-2">
                            {counted.map((activity) => (
                              <li key={activity.id} className="flex min-w-0 items-start gap-3 rounded-xl border border-ink-700 bg-ink-850/70 p-3">
                                <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-lg bg-gold/15 text-lg">{activity.icon}</span>
                                <span className="min-w-0">
                                  <span className="block font-semibold text-mist-100">{activity.label}</span>
                                  {activity.blurb ? <span className="mt-0.5 block text-xs leading-relaxed text-mist-400">{activity.blurb}</span> : null}
                                  <span className="mt-2 inline-flex rounded-md bg-ink-700/60 px-2 py-1 text-[11px] text-mist-300">Counts ×{activity.weight}</span>
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : engagementsLoading ? (
                          <p className="rounded-xl border border-ink-700 bg-ink-850 p-3 text-sm text-mist-400">Loading this campaign&rsquo;s activities…</p>
                        ) : (
                          <p className="rounded-xl border border-dashed border-ink-600 p-3 text-sm text-mist-400">
                            {c.blurb?.trim() || `Join ${c.orgName} and help make this campaign happen.`}
                          </p>
                        )}
                        {goal ? <p className="flex items-center gap-2 rounded-xl bg-gold/10 px-3 py-2 text-xs font-medium text-gold-text"><Icon name="target" className="size-4 shrink-0" />{goal}</p> : null}
                      </div>
                    ) : (
                      <p className="mt-1 text-sm leading-relaxed text-mist-400">{step.body}</p>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </div>

      <footer className="mt-9 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-ink-700 pt-4 text-xs text-mist-500">
        <a
          href={addressUrl(CONTRACT_ADDRESS)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-1.5 hover:text-gold-text"
        >
          Recorded on Avalanche · {shortAddress(CONTRACT_ADDRESS)} <Icon name="external-link" className="size-3" />
        </a>
        <ShareLink slug={c.slug} />
      </footer>
    </div>
  );
}

function CampaignCover({ src, title }: { src: string; title: string }) {
  // This bundled banner has a square edition without the wide side margins.
  const square = src === "/images/campaigns/pdf-color-game.jpg";
  return (
    <div className="relative isolate flex min-w-0 justify-center px-4 py-2 md:px-2">
      <div aria-hidden className="absolute inset-0 -z-10 bg-[radial-gradient(var(--color-gold-line)_1px,transparent_1px)] bg-size-[14px_14px] opacity-35 mask-radial-at-center mask-radial-from-50% mask-radial-to-75%" />
      <div className="relative max-w-full rotate-2 rounded-2xl bg-white p-2 shadow-[0_12px_30px_-12px_rgb(60_36_6/0.35)]">
        <span aria-hidden className="absolute -top-2 left-1/2 h-6 w-24 -translate-x-1/2 -rotate-6 bg-gold/65" />
        {/* Businesses can supply images from any host. Keep the full artwork visible. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={square ? "/images/campaigns/pdf-color-game-square.jpg" : src}
          alt={title}
          width={square ? 1200 : 1600}
          height={square ? 1200 : 900}
          fetchPriority="high"
          decoding="async"
          className="h-auto max-h-60 w-auto max-w-full rounded-lg object-contain sm:max-h-72 lg:max-h-80"
        />
      </div>
    </div>
  );
}

function ShareLink({ slug }: { slug: string }) {
  const { success, error } = useToast();
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(`${window.location.origin}/c/${slug}`);
          success("Campaign link copied");
        } catch {
          error("Could not copy the campaign link");
        }
      }}
      className="min-h-11 font-semibold text-gold-text underline underline-offset-4"
    >
      Copy public campaign link
    </button>
  );
}
