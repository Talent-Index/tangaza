"use client";

import Link from "next/link";
import { useState } from "react";
import { useActiveAccount } from "thirdweb/react";
import { SignIn } from "@/components/customer/SignIn";
import { useToast } from "@/components/toast";
import { BrandMark, Button, Card, ErrorNote, SectionTitle, TxReceipt } from "@/components/ui";
import { kesLabel } from "@/lib/format";
import { pledgeMessage } from "@/lib/pledge";
import { LOCATION_TYPES, type LocationType } from "@/lib/types";

/**
 * A business applying to run rewards.
 *
 * The pledge is signed rather than merely typed because the spending guardrail it names
 * is written once on-chain and no function can raise it afterwards. Signing is the
 * business saying what it is putting up, in a way it cannot later deny.
 *
 * The guardrail amount is NOT asked for. No money changes hands at registration (there
 * is no payment system yet), so a "budget" input only scared people into thinking they
 * were being charged. Every business gets the same default cap; the form stays about
 * what they'll give back, not what they must put up.
 *
 * It ends in "we'll be in touch" rather than a live contract because `registerOrg` is
 * `onlyOwner` — see the note at the bottom of the page, which says so plainly rather
 * than pretending the button did more than it did.
 */
const DEFAULT_CAP_KES = 50000;
export default function RegisterPage() {
  const account = useActiveAccount();

  if (!account) return <SignedOut />;

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col overflow-x-clip px-4 py-8 sm:px-6 sm:py-10">
      <header className="mb-8 flex items-center justify-between gap-3 sm:mb-10">
        <Link href="/" className="min-w-0 shrink">
          <BrandMark className="text-base sm:text-lg" />
        </Link>
        <Link href="/org" className="shrink-0 text-xs text-mist-500 hover:text-mist-300">
          Already registered? →
        </Link>
      </header>

      <main className="flex-1">
        <ApplyForm address={account.address} />
      </main>
    </div>
  );
}

function SignedOut() {
  return (
    <div className="grid min-h-dvh lg:grid-cols-2">
      <section className="flex flex-col px-6 py-8 sm:px-10 lg:px-14">
        <div className="flex items-center justify-between gap-3">
          <Link href="/" className="min-w-0">
            <BrandMark className="text-base sm:text-lg" />
          </Link>
          <Link
            href="/org"
            className="shrink-0 text-xs text-mist-500 underline-offset-4 hover:text-mist-300 hover:underline"
          >
            Already registered? →
          </Link>
        </div>

        <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center py-10">
          <p className="text-sm text-mist-500">Sign in with the account that will approve activities</p>
          <h1 className="mt-2 font-display text-3xl font-bold tracking-tight">Register your business</h1>
          <div className="mt-8">
            <SignIn kicker="For businesses" />
          </div>
          <p className="mt-8 text-center text-sm text-mist-500">
            Taking part in a campaign?{" "}
            <Link href="/auth" className="text-mist-100 underline underline-offset-4 hover:text-gold-text">
              Sign in here
            </Link>
            <br />
            Need help?{" "}
            <Link href="/book" className="text-gold-text underline underline-offset-4">
              Book a 5-minute call
            </Link>
          </p>
        </div>
      </section>

      <aside className="relative hidden p-4 lg:block">
        <div className="flex h-full flex-col rounded-[2rem] border border-ink-700 bg-ink-850 px-10 py-8">
          <div className="flex justify-end">
            <Link
              href="/org"
              className="rounded-full border border-ink-600 px-4 py-2 text-sm text-mist-300 transition hover:border-ink-500 hover:text-mist-100"
            >
              Already registered?
            </Link>
          </div>

          <div className="flex flex-1 flex-col items-center justify-center text-center">
            <div className="relative h-44 w-64" aria-hidden>
              <span className="absolute left-1/2 top-2 h-24 w-52 -translate-x-1/2 rounded-2xl border border-ink-600 bg-ink-800" />
              <span className="absolute left-1/2 top-8 h-24 w-44 -translate-x-1/2 rounded-2xl border border-ink-600 bg-ink-700" />
              <span className="absolute left-1/2 top-16 h-24 w-36 -translate-x-1/2 rounded-2xl border border-crimson-500/40 bg-ink-850" />
            </div>
            <p className="mt-12 font-mono text-[11px] uppercase tracking-[0.22em] text-gold-text">
              For businesses
            </p>
            <h2 className="poster mt-4 max-w-md text-5xl">
              Grow with the people who <span className="text-gold-text">care about your business.</span>
            </h2>
            <p className="mt-5 max-w-md text-sm leading-relaxed text-mist-400">
              Tell us where customers find you and what you would like to offer them.
              Then create a campaign with its own goal, activities and reward.
            </p>
          </div>

          <p className="text-center text-sm font-bold text-ok">Your first two campaigns are free</p>
        </div>
      </aside>
    </div>
  );
}

function ApplyForm({ address }: { address: string }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [locationType, setLocationType] = useState<LocationType | "">("");
  const [bizAddress, setBizAddress] = useState("");
  const [socials, setSocials] = useState({ x: "", tiktok: "", instagram: "" });
  const [pledge, setPledge] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Null until the pledge is filed. Then it carries what actually happened on-chain,
  // because "we'll register you" and "you are registered" are different promises.
  const [done, setDone] = useState<
    { registered: boolean; orgId?: string; txHash?: string } | null
  >(null);
  const { success, error: toastError } = useToast();

  const account = useActiveAccount();

  async function apply(e: React.FormEvent) {
    e.preventDefault();
    if (!account) return;
    setError(null);
    if (!locationType) {
      setError("Choose whether your business is online, physical or both");
      return;
    }
    setSubmitting(true);

    try {
      // The on-chain cap must be > 0, so every business signs for the same default
      // guardrail — nobody is asked to "put up" money that never actually moves.
      const ts = Date.now();
      const signature = await account.signMessage({
        message: pledgeMessage({
          name: name.trim(),
          approverAddress: address,
          emissionCapKes: DEFAULT_CAP_KES,
          pledge: pledge.trim(),
          ts,
        }),
      });

      const res = await fetch("/api/applications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          contactEmail: email.trim() || undefined,
          contactPhone: phone.trim(),
          locationType,
          address: bizAddress.trim(),
          socialX: socials.x.trim() || undefined,
          socialTiktok: socials.tiktok.trim() || undefined,
          socialInstagram: socials.instagram.trim() || undefined,
          approverAddress: address,
          emissionCapKes: DEFAULT_CAP_KES,
          pledge: pledge.trim(),
          ts,
          signature,
        }),
      });

      const json = (await res.json()) as {
        error?: string;
        registered?: boolean;
        orgId?: string;
        txHash?: string;
      };
      if (!res.ok) throw new Error(json.error ?? "Could not submit");
      setDone({
        registered: Boolean(json.registered),
        orgId: json.orgId,
        txHash: json.txHash,
      });
      success(json.registered ? `Registered on Avalanche as org #${json.orgId}` : "Pledge signed");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not submit";
      setError(msg);
      toastError(msg);
    } finally {
      setSubmitting(false);
    }
  }

  if (done) {
    return (
      <div className="animate-pop py-16 text-center">
        <div className="mx-auto mb-5 grid size-16 place-items-center rounded-full bg-jade-500/15 text-3xl">
          ✓
        </div>
        {done.registered ? (
          <>
            <p className="text-xl font-bold">{name} is live on Avalanche</p>
            <p className="mx-auto mt-2 max-w-md text-sm text-mist-500">
              Registered as org #{done.orgId}, and your wallet is the approver. Next: create
              your first campaign — what you&rsquo;re pushing, what people should do, and
              what they earn (cash, airtime, merch, a discount or something else).
            </p>
            {done.txHash ? (
              <div className="mt-5 flex justify-center">
                <TxReceipt hash={done.txHash} label="Registration" />
              </div>
            ) : null}
            <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
              <Link
                href="/org/campaigns"
                className="inline-block rounded-full bg-crimson-500 px-5 py-3 text-sm font-semibold text-white transition hover:bg-crimson-400"
              >
                Create a campaign →
              </Link>
              <Link
                href="/org"
                className="inline-block rounded-full border border-ink-600 px-5 py-3 text-sm font-medium text-mist-300 transition hover:border-ink-500"
              >
                Business portal
              </Link>
            </div>
          </>
        ) : (
          <>
            <p className="text-xl font-bold">Pledge signed</p>
            <p className="mx-auto mt-2 max-w-md text-sm text-mist-500">
              We&rsquo;ll register {name} on Avalanche and send you the contract address.
              Your signature is on file against the pledge, with a built-in{" "}
              {kesLabel(DEFAULT_CAP_KES)} spending guardrail — nothing to pay now; you
              decide the actual rewards later under Rewards.
            </p>
          </>
        )}
      </div>
    );
  }

  return (
    <form onSubmit={apply} className="animate-rise space-y-8">
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight">Register your business</h1>
        <p className="mt-1 text-sm text-mist-500">
          {name.trim() ? `Set up ${name.trim()} on Ubu-Tangaza. ` : "Set up your business on Ubu-Tangaza. "}
          This account will approve submitted activities.
          {" "}
          <code className="tabular text-mist-300">
            {address.slice(0, 6)}…{address.slice(-4)}
          </code>{" "}
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Business name">
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Mama Njeri's Salon"
            className="w-full rounded-full border border-ink-700 bg-ink-850 px-4 py-3 text-sm outline-none placeholder:text-mist-500 focus:border-crimson-500"
          />
        </Field>
        <Field label="Phone number">
          <input
            required
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="0712 345 678"
            className={PILL_INPUT}
          />
        </Field>
      </div>

      <Field label="Where customers find you">
        <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Where customers find you">
          {LOCATION_TYPES.map((l) => {
            const on = locationType === l.id;
            return (
              <button
                key={l.id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => setLocationType(l.id)}
                className={`min-h-12 rounded-xl border px-4 py-3 text-left transition ${
                  on
                    ? "border-crimson-500 bg-crimson-500/10"
                    : "border-ink-700 bg-ink-850 hover:border-ink-600"
                }`}
              >
                <span className={`block text-sm font-semibold ${on ? "text-crimson-300" : ""}`}>
                  {l.label}
                </span>
                <span className="mt-0.5 block text-xs text-mist-500">{l.hint}</span>
              </button>
            );
          })}
        </div>
      </Field>

      {locationType ? (
        <section className="overflow-hidden rounded-2xl border border-gold-line/35 bg-gold/5">
          <div className="flex items-center gap-3 border-b border-gold-line/20 px-4 py-3">
            <span className="grid size-10 place-items-center rounded-xl bg-gold/15 text-lg" aria-hidden>
              {locationType === "online" ? "🌐" : locationType === "physical" ? "📍" : "🏪"}
            </span>
            <div className="min-w-0">
              <p className="truncate font-semibold">{name.trim() || "Your business"}</p>
              <p className="text-xs text-mist-400">
                {LOCATION_TYPES.find((item) => item.id === locationType)?.hint}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 px-4 py-3 text-xs text-mist-400">
            <span className="rounded-full border border-ink-600 px-2.5 py-1">Business profile</span>
            <span aria-hidden className="text-gold-text">→</span>
            <span className="rounded-full border border-ink-600 px-2.5 py-1">Campaign</span>
            <span aria-hidden className="text-gold-text">→</span>
            <span className="rounded-full border border-ink-600 px-2.5 py-1">Customer activity</span>
            <span aria-hidden className="text-gold-text">→</span>
            <span className="rounded-full border border-ink-600 px-2.5 py-1">Reward</span>
          </div>
        </section>
      ) : null}

      {locationType ? (
        <Field label={locationType === "online" ? "Website or shop link" : "Address"}>
          <input
            required
            value={bizAddress}
            maxLength={300}
            onChange={(e) => setBizAddress(e.target.value)}
            placeholder={
              locationType === "online"
                ? "mamanjeri.co.ke or instagram.com/mamanjeri"
                : locationType === "both"
                  ? "Shop 4, Moi Avenue, Nairobi · mamanjeri.co.ke"
                  : "Shop 4, Moi Avenue, Nairobi"
            }
            className={PILL_INPUT}
          />
        </Field>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Contact email (optional)">
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@business.co.ke"
            className={PILL_INPUT}
          />
        </Field>
      </div>

      <Field label="Social handles (optional)">
        <div className="grid gap-3 sm:grid-cols-3">
          {(
            [
              ["x", "X", "@mamanjeri"],
              ["tiktok", "TikTok", "@mamanjeri"],
              ["instagram", "Instagram", "@mamanjeri"],
            ] as const
          ).map(([key, label, placeholder]) => (
            <label key={key} className="block min-w-0">
              <span className="mb-1 block text-xs text-mist-500">{label}</span>
              <input
                value={socials[key]}
                maxLength={120}
                onChange={(e) => setSocials((s) => ({ ...s, [key]: e.target.value }))}
                placeholder={placeholder}
                className={PILL_INPUT}
              />
            </label>
          ))}
        </div>
      </Field>

      <Field label={name.trim() ? `What ${name.trim()} will give` : "What your business will give"}>
        <textarea
          required
          rows={5}
          maxLength={2000}
          value={pledge}
          onChange={(e) => setPledge(e.target.value)}
          placeholder="Describe what someone can earn and what they need to do. For example, bring a new customer for a free coffee, or share a post for a discount."
          className="w-full resize-none rounded-xl border border-ink-700 bg-ink-850 px-4 py-3 text-sm outline-none placeholder:text-mist-500 focus:border-crimson-500"
        />
        <p className="mt-2 text-xs text-mist-500">
          This is the part you sign. Your community can read it, and you can&rsquo;t
          quietly change what you promised.
        </p>
      </Field>

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <Button type="submit" disabled={submitting} className="w-full">
        {submitting ? "Signing…" : "Sign the pledge"}
      </Button>
      <p className="text-center text-xs text-mist-500">
        By signing the pledge you agree to our{" "}
        <Link href="/terms" className="text-mist-300 underline underline-offset-4">
          Terms of Service
        </Link>{" "}
        and{" "}
        <Link href="/privacy" className="text-mist-300 underline underline-offset-4">
          Privacy Policy
        </Link>
        .
      </p>

      <section>
        <SectionTitle>What happens next</SectionTitle>
        <Card className="bg-ink-850/60">
          <p className="text-xs leading-relaxed text-mist-500">
            We register you on Avalanche, because registering a business mints the
            right to issue rewards under a spending guardrail nobody can later raise —
            so it isn&rsquo;t a button anyone gets to press for themselves. Nothing is
            paid or deposited. Once your business is on-chain you define what you
            reward, what it&rsquo;s worth, and the levels people climb.
          </p>
        </Card>
      </section>
    </form>
  );
}

const PILL_INPUT =
  "w-full rounded-full border border-ink-700 bg-ink-850 px-4 py-3 text-sm outline-none placeholder:text-mist-500 focus:border-crimson-500";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <label className="block text-xs font-semibold uppercase tracking-[0.14em] text-mist-500">
        {label}
      </label>
      {children}
    </div>
  );
}
