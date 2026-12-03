/** Activity kinds, matching the contract's ActivityType enum ordering. */
export const ACTIVITY_TYPES = [
  {
    id: 0,
    key: "REFERRAL",
    label: "Referral",
    blurb: "You brought a new customer to the business",
    icon: "👥",
  },
  {
    id: 1,
    key: "SOCIAL_POST",
    label: "Post on X",
    blurb: "You posted about the business on X",
    icon: "𝕏",
  },
  {
    id: 2,
    key: "EVENT_HOSTED",
    label: "Brought an event",
    blurb: "You brought an event or meetup to the business",
    icon: "🎤",
  },
] as const;

export type ActivityTypeId = (typeof ACTIVITY_TYPES)[number]["id"];

export const activityLabel = (id: number) =>
  ACTIVITY_TYPES.find((t) => t.id === id)?.label ?? "Activity";

export const activityIcon = (id: number) =>
  ACTIVITY_TYPES.find((t) => t.id === id)?.icon ?? "•";

/** Reward kinds, matching the contract's RewardType enum ordering. */
export const REWARD_TYPES = [
  { id: 0, key: "AIRTIME", label: "Airtime", blurb: "KES 500 airtime, any network", icon: "📱" },
  { id: 1, key: "DATA_BUNDLE", label: "Data bundle", blurb: "KES 500 of data", icon: "📶" },
  { id: 2, key: "VOUCHER", label: "Voucher", blurb: "KES 500 voucher at the business", icon: "🎟️" },
] as const;

export type RewardTypeId = (typeof REWARD_TYPES)[number]["id"];

export const rewardLabel = (id: number) =>
  REWARD_TYPES.find((t) => t.id === id)?.label ?? "Reward";

/**
 * The off-chain reward model. A business rewards its people its own way — any amount,
 * any currency, cash or not — honoured off-platform, so this is deliberately open and
 * not tied to the contract's fixed KES credit.
 */
export const REWARD_CURRENCIES = [
  { code: "KES", label: "Kenyan Shilling", symbol: "KSh" },
  { code: "USD", label: "US Dollar", symbol: "$" },
  { code: "EUR", label: "Euro", symbol: "€" },
  { code: "GBP", label: "British Pound", symbol: "£" },
  { code: "NGN", label: "Nigerian Naira", symbol: "₦" },
  { code: "GHS", label: "Ghanaian Cedi", symbol: "₵" },
  { code: "ZAR", label: "South African Rand", symbol: "R" },
  { code: "UGX", label: "Ugandan Shilling", symbol: "USh" },
  { code: "TZS", label: "Tanzanian Shilling", symbol: "TSh" },
  { code: "INR", label: "Indian Rupee", symbol: "₹" },
] as const;

export type CurrencyCode = (typeof REWARD_CURRENCIES)[number]["code"];

export const CURRENCY_CODES = REWARD_CURRENCIES.map((c) => c.code) as readonly string[];

export const currencySymbol = (code?: string) =>
  REWARD_CURRENCIES.find((c) => c.code === code)?.symbol ?? code ?? "";

/** The form a reward takes. `cash` implies a money amount; the rest can be amount-free. */
export const PAYOUT_KINDS = [
  { id: "cash", label: "Cash", icon: "💵" },
  { id: "airtime", label: "Airtime", icon: "📱" },
  { id: "data", label: "Data bundle", icon: "📶" },
  { id: "merch", label: "Merch", icon: "👕" },
  { id: "voucher", label: "Voucher", icon: "🎟️" },
  { id: "discount", label: "Discount", icon: "🏷️" },
  { id: "product", label: "Free product", icon: "🎁" },
  { id: "other", label: "Something else", icon: "✨" },
] as const;

export type PayoutKind = (typeof PAYOUT_KINDS)[number]["id"];

/**
 * Ready-made rewards. Choosing one fills the kind, amount and description the
 * campaign and the level form already save. An empty amount means the field stays blank.
 */
export const REWARD_PRESETS = [
  { id: "tshirts", label: "T-shirts", kind: "merch", amount: "", currency: "KES" },
  { id: "airtime", label: "Airtime", kind: "airtime", amount: "", currency: "KES" },
  { id: "gifts", label: "Gifts from the shop", kind: "product", amount: "", currency: "KES" },
  { id: "discount", label: "A discount from the shop (10–20%)", kind: "discount", amount: "", currency: "KES" },
  { id: "cash300", label: "Small cash: KES 300", kind: "cash", amount: "300", currency: "KES" },
  { id: "cash1000", label: "Small cash: KES 1,000", kind: "cash", amount: "1000", currency: "KES" },
] as const;

export type RewardPreset = (typeof REWARD_PRESETS)[number];

/** Which preset the current fields match, if the business has not edited them. */
export function matchingRewardPreset(fields: {
  kind: string;
  note: string;
  amount: string;
  currency?: string;
}): RewardPreset | undefined {
  return REWARD_PRESETS.find((p) => {
    if (fields.kind !== p.kind || fields.note.trim() !== p.label) return false;
    if (fields.amount !== p.amount) return false;
    if (p.amount && fields.currency !== p.currency) return false;
    return true;
  });
}

export const PAYOUT_KIND_IDS = PAYOUT_KINDS.map((k) => k.id) as readonly string[];

export const payoutKindLabel = (id?: string) =>
  PAYOUT_KINDS.find((k) => k.id === id)?.label ?? id ?? "";

/** "500 KSh airtime", "15% discount" (discount reads as a percentage), "Free product". */
export function formatReward(p: {
  amount?: number | null;
  currency?: string | null;
  rewardKind?: string | null;
}): string {
  const kind = p.rewardKind ?? undefined;
  const label = payoutKindLabel(kind);
  if (p.amount == null) return label || "Reward";
  if (kind === "discount") return `${p.amount}% ${label.toLowerCase()}`;
  const money = `${currencySymbol(p.currency ?? undefined)}${p.amount.toLocaleString("en-KE")}`.trim();
  return kind && kind !== "cash" ? `${money} ${label.toLowerCase()}` : money;
}

/**
 * How many rewards `approved` actions have earned under a campaign's rule: one at
 * `threshold` (default 1), or one per `threshold` when the reward repeats.
 * Shared by the server ledger and the pages so the two can't disagree.
 */
export function rewardsEarned(approved: number, threshold?: number | null, repeats?: boolean): number {
  const t = threshold && threshold > 0 ? threshold : 1;
  if (approved < t) return 0;
  return repeats ? Math.floor(approved / t) : 1;
}

/** Approved actions still needed for the next reward; undefined once a one-off reward is earned. */
export function actionsToNextReward(
  approved: number,
  threshold?: number | null,
  repeats?: boolean
): number | undefined {
  const t = threshold && threshold > 0 ? threshold : 1;
  if (!repeats) return approved >= t ? undefined : t - approved;
  return t - (approved % t);
}

/** "A branded T-shirt" when the business described it, else formatReward's "500 KSh airtime". */
export function describeCampaignReward(c: {
  rewardKind?: string | null;
  rewardAmount?: number | null;
  rewardCurrency?: string | null;
  rewardNote?: string | null;
}): string | undefined {
  if (!c.rewardKind) return undefined;
  const base = formatReward({ amount: c.rewardAmount, currency: c.rewardCurrency, rewardKind: c.rewardKind });
  return c.rewardNote?.trim() ? `${base} — ${c.rewardNote.trim()}` : base;
}

/** "for 1 approved action", "for every 5 approved actions". */
export function describeRewardRule(threshold?: number | null, repeats?: boolean, unit = "approved action"): string {
  const t = threshold && threshold > 0 ? threshold : 1;
  const units = t === 1 ? unit : `${unit}s`;
  if (repeats) return t === 1 ? `for every ${unit}` : `for every ${t} ${units}`;
  return `once someone reaches ${t} ${units}`;
}

/**
 * What proof an engagement asks for. Decides which input the submit form renders.
 */
export const PROOF_KINDS = [
  { id: "link", label: "Any link", hint: "https://…" },
  { id: "x_link", label: "Post on X", hint: "https://x.com/you/status/…" },
  { id: "social_link", label: "Instagram / TikTok / Facebook", hint: "https://…" },
  { id: "screenshot", label: "Photo / image", hint: "A photo — receipt, items, a visit" },
  {
    id: "referral_code",
    label: "Referral (share link)",
    hint: "Share your /s/ link — no code to type",
  },
  { id: "none", label: "No proof", hint: "The business verifies this offline" },
] as const;

export type ProofKind = (typeof PROOF_KINDS)[number]["id"];

export const proofHint = (kind: ProofKind) =>
  PROOF_KINDS.find((p) => p.id === kind)?.hint ?? "https://…";

/**
 * An engagement a business has chosen to reward. Defined by the business, stored
 * off-chain, and unlimited in number — unlike the contract's fixed ActivityType enum.
 *
 * `weight` is the reward dial: how many on-chain activities one approval counts for.
 * `chainCategory` is which of the contract's three enum values it reports as, so
 * on-chain history stays meaningful when a business invents its own categories.
 */
export interface EngagementType {
  id: string;
  orgId: string;
  label: string;
  blurb?: string;
  icon: string;
  proofKind: ProofKind;
  chainCategory: number;
  weight: number;
  active: boolean;
  sortOrder: number;
}

/**
 * How much we trust that an X handle belongs to the wallet that claimed it.
 *
 * "claimed" is self-declared and proves nothing — anyone can type @jack. Only
 * "verified" links (OAuth, or the business vouching by hand) are eligible for
 * automatic ingestion, because that path leads to a reward.
 */
export type XLinkStatus = "claimed" | "verified";

export interface AdvocateXLink {
  orgId: string;
  address: string;
  xUserId: string;
  xUsername: string;
  status: XLinkStatus;
  linkedAt: string;
  verifiedAt?: string;
}

/** Strips @, whitespace and a pasted profile URL down to the bare handle. */
export function normaliseHandle(input: string): string {
  return input
    .trim()
    .replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, "")
    .replace(/^@/, "")
    .split(/[/?#]/)[0]
    .toLowerCase();
}

/** X allows 1–15 chars, letters/digits/underscore only. */
export const isValidHandle = (h: string) => /^[a-z0-9_]{1,15}$/.test(h);

/** A submission waiting for the org to approve it. Lives off-chain only. */
export type PendingStatus = "pending" | "approved" | "rejected";

export interface PendingActivity {
  id: string;
  orgId: string;
  advocate: string;
  advocateLabel?: string;
  /**
   * The name the advocate goes by right now, resolved across every business at read
   * time — unlike advocateLabel, which is whatever travelled with the submission.
   * Display should prefer this: people fix their names after the fact and expect the
   * fix to take everywhere.
   */
  advocateCurrentName?: string;
  engagementTypeId?: string;
  /** Set when the submission arrived through a campaign link. */
  campaignId?: string;
  /** Copied from the engagement type at submission time so history cannot shift. */
  typeLabel: string;
  typeIcon: string;
  /** The contract's ActivityType this reports as. */
  activityType: number;
  /** On-chain activities this approval is worth. */
  weight: number;
  proofUrl: string;
  note?: string;
  status: PendingStatus;
  submittedAt: string;
  decidedAt?: string;
  txHash?: string;
  /** The advocate's own on-chain submitActivity transaction. */
  submitTx?: string;
  rejectionReason?: string;
}

/* ------------------------------------------------------------ campaign goals */

/**
 * What a business wants to ACHIEVE with a campaign. Client-safe (no server imports).
 *
 * Progress toward any goal is the number of APPROVED actions under the campaign —
 * never revenue or sales, which Tangaza does not see. `unit` is only the default name
 * for what is being counted; the business can rename it.
 */
export const GOAL_TYPES = [
  {
    id: "launch",
    label: "Launch a product",
    short: "Launch",
    icon: "send",
    unit: "sign-ups",
    blurb: "Get people to try or sign up for something new",
    offerHint: "What are you launching?",
    // chainCategory of the engagement types worth pre-selecting (0 referral, 1 post, 2 event)
    categories: [1, 0],
  },
  {
    id: "event",
    label: "Fill an event",
    short: "Event",
    icon: "calendar",
    unit: "RSVPs",
    blurb: "Fill seats, tickets or a guest list",
    offerHint: "Which event?",
    categories: [0, 2, 1],
  },
  {
    id: "community",
    label: "Grow a community",
    short: "Community",
    icon: "user-check",
    unit: "new members",
    blurb: "Bring in members, followers or regulars",
    offerHint: "Which community or group?",
    categories: [0, 1],
  },
  {
    id: "bookings",
    label: "Get more bookings",
    short: "Bookings",
    icon: "clock",
    unit: "bookings",
    blurb: "Send people to book an appointment or a table",
    offerHint: "What can people book?",
    categories: [0],
  },
  {
    id: "awareness",
    label: "Build awareness",
    short: "Awareness",
    icon: "chat",
    unit: "posts",
    blurb: "Get more people talking about the business",
    offerHint: "What should people talk about?",
    categories: [1],
  },
  {
    id: "other",
    label: "Something else",
    short: "Other",
    icon: "clipboard",
    unit: "approved actions",
    blurb: "A different goal, counted in approved actions",
    offerHint: "What are you pushing?",
    categories: [] as number[],
  },
] as const;

export type GoalType = (typeof GOAL_TYPES)[number]["id"];

export const isGoalType = (v: unknown): v is GoalType =>
  typeof v === "string" && GOAL_TYPES.some((g) => g.id === v);

export const goalMeta = (id: GoalType | undefined) => GOAL_TYPES.find((g) => g.id === id);

/** What is counted when the business hasn't named it. */
export const DEFAULT_GOAL_LABEL = "approved actions";

/** Where a campaign's audience is, stage by stage — see store.getCampaignFunnel. */
export interface CampaignFunnel {
  /** People who generated a personal share link (the business counts as one). */
  shares: number;
  /** Total clicks on those links. */
  clicks: number;
  /** People who joined the campaign. */
  joined: number;
  /** Every submission made under the campaign, whatever its status. */
  submitted: number;
  approved: number;
  rejected: number;
  pending: number;
}

/* ------------------------------------------------------------ business profile */

/** How customers reach a business, asked at registration. */
export const LOCATION_TYPES = [
  { id: "physical", label: "Physical", hint: "A shop, salon or office people visit" },
  { id: "online", label: "Online", hint: "A website, online shop or social page" },
  { id: "both", label: "Both", hint: "A physical place and an online shop" },
] as const;

export type LocationType = (typeof LOCATION_TYPES)[number]["id"];

export const isLocationType = (v: unknown): v is LocationType =>
  typeof v === "string" && LOCATION_TYPES.some((l) => l.id === v);

/** "Physical · Shop 4, Moi Avenue" — empty string when nothing was given. */
export function describeLocation(d: { locationType?: string; address?: string }): string {
  const type = LOCATION_TYPES.find((l) => l.id === d.locationType)?.label;
  return [type, d.address].filter(Boolean).join(" · ");
}

/** "X @a · TikTok @b" from whichever handles were given. */
export function describeSocials(d: { socialX?: string; socialTiktok?: string; socialInstagram?: string }): string {
  const at = (h: string) => (/^https?:\/\//i.test(h) ? h : `@${h}`);
  return (
    [
      ["X", d.socialX],
      ["TikTok", d.socialTiktok],
      ["Instagram", d.socialInstagram],
    ] as const
  )
    .filter(([, h]) => h)
    .map(([n, h]) => `${n} ${at(h as string)}`)
    .join(" · ");
}
