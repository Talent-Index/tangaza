"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";

/**
 * A value shown in full, with a button that copies it.
 *
 * Built for wallet addresses. Everywhere else in the app an address is shortened —
 * `0xf66C…9EfF` — which is right for a label and useless for the one job that matters
 * at sign-in: telling somebody else which account you are. A business whose wallet is
 * not yet the registered approver cannot reach /org/account at all (OrgShell hands
 * every /org/* route to NoBusinessYet), so the shortened form on that screen was the
 * only thing they had, and it cannot be retyped or pasted.
 *
 * Three deliberate choices:
 *
 *   - The full value is rendered, wrapping mid-string on narrow screens. No ellipsis.
 *   - `select-all` means one tap selects the whole thing, so a long-press copy works
 *     even when the button cannot.
 *   - A failed copy says so. `navigator.clipboard` is undefined over plain http and
 *     inside some in-app browsers (a campaign link opened in the X app), and flashing
 *     "Copied" at someone holding an empty clipboard is worse than saying nothing.
 */
export function CopyField({
  value,
  label = "Copy",
  className = "",
}: {
  value: string;
  /** Used for the button's accessible name — e.g. "Copy wallet address". */
  label?: string;
  className?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear a pending reset on unmount, so a copy on a screen that then navigates away
  // does not call setState on an unmounted component.
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  async function copy() {
    if (timer.current) clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
    timer.current = setTimeout(() => setState("idle"), 2500);
  }

  return (
    <div className={className}>
      <div className="flex items-center gap-2 rounded-xl border border-ink-600 bg-ink-900 py-1 pr-1 pl-3">
        <code className="tabular min-w-0 flex-1 text-left text-xs text-mist-300 select-all [overflow-wrap:anywhere]">
          {value}
        </code>
        <button
          type="button"
          onClick={copy}
          aria-label={label}
          title={label}
          className="grid size-11 shrink-0 place-items-center rounded-lg bg-ink-700 text-mist-300 transition hover:bg-ink-600 hover:text-mist-100"
        >
          <Icon name={state === "copied" ? "check" : "copy"} className="size-5" />
        </button>
      </div>
      {/* Reserved height: feedback must not shove the page around under the cursor. */}
      <p
        aria-live="polite"
        className="min-h-[1.125rem] pt-1 text-xs text-mist-500"
      >
        {state === "copied"
          ? "Copied"
          : state === "failed"
            ? "Couldn't copy — tap the address to select it."
            : ""}
      </p>
    </div>
  );
}
