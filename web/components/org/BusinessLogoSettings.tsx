"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useActiveAccount } from "thirdweb/react";
import { BusinessLogo } from "@/components/BusinessLogo";
import { useToast } from "@/components/toast";
import { ErrorNote, Spinner } from "@/components/ui";
import { ORG_ACTIONS, signOrgAction } from "@/lib/org-action";

/**
 * Upload or remove the business logo. The file is stored like a campaign cover;
 * the URL is saved with the approver's signature.
 */
export function BusinessLogoSettings({
  orgId,
  logoUrl,
  canEdit,
  onSaved,
}: {
  orgId: bigint;
  logoUrl: string;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const account = useActiveAccount();
  const inputRef = useRef<HTMLInputElement>(null);
  const [current, setCurrent] = useState(logoUrl);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { success, error: toastError } = useToast();

  useEffect(() => setCurrent(logoUrl), [logoUrl]);

  const sign = useCallback(async () => {
    if (!account) throw new Error("Connect your approver wallet first");
    return signOrgAction(account, orgId, ORG_ACTIONS.orgLogo);
  }, [account, orgId]);

  const upload = useCallback(
    async (file: File) => {
      setError(null);
      setBusy(true);
      try {
        const auth = await sign();
        const body = new FormData();
        body.append("file", file);
        body.append("orgId", String(orgId));
        body.append("address", auth.address);
        body.append("ts", String(auth.ts));
        body.append("signature", auth.signature);
        const res = await fetch("/api/upload/org-logo", { method: "POST", body });
        const json = (await res.json()) as { url?: string; error?: string };
        if (!res.ok || !json.url) throw new Error(json.error ?? "Upload failed");
        setCurrent(json.url);
        onSaved();
        success("Logo saved");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Upload failed";
        setError(msg);
        toastError(msg);
      } finally {
        setBusy(false);
      }
    },
    [onSaved, orgId, sign, success, toastError]
  );

  async function remove() {
    setError(null);
    setBusy(true);
    try {
      const auth = await sign();
      const res = await fetch("/api/org", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgId: String(orgId), logoUrl: null, ...auth }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? "Could not remove the logo");
      setCurrent("");
      onSaved();
      success("Logo removed");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not remove the logo";
      setError(msg);
      toastError(msg);
    } finally {
      setBusy(false);
    }
  }

  function onFiles(files: FileList | null) {
    const file = files?.[0];
    if (file) void upload(file);
  }

  if (!canEdit && !current) return null;

  return (
    <section className="rounded-xl border border-ink-700 bg-ink-850/60 p-4 sm:p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        {current ? (
          <div className="relative size-28 shrink-0">
            <BusinessLogo
              src={current}
              className="size-28 rounded-xl border border-ink-600 bg-white object-cover"
            />
            {canEdit ? (
              <button
                type="button"
                onClick={() => void remove()}
                disabled={busy}
                className="absolute -right-2 -top-2 rounded-full border border-ink-600 bg-ink-850 px-2 py-1 text-xs text-mist-300 hover:text-white disabled:opacity-50"
              >
                Remove
              </button>
            ) : null}
          </div>
        ) : (
          <div
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") inputRef.current?.click();
            }}
            onDragEnter={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              setDragging(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              onFiles(e.dataTransfer.files);
            }}
            onClick={() => inputRef.current?.click()}
            className={`grid size-28 shrink-0 cursor-pointer place-items-center rounded-xl border-2 border-dashed transition ${
              dragging
                ? "border-crimson-500 bg-crimson-500/10"
                : "border-ink-600 bg-ink-850 hover:border-ink-500"
            }`}
          >
            {busy ? (
              <Spinner className="size-6" />
            ) : (
              <span className="px-2 text-center text-[11px] leading-snug text-mist-400">
                Add logo
              </span>
            )}
          </div>
        )}

        <div className="min-w-0">
          <h2 className="text-base font-bold">Business logo</h2>
          <p className="mt-1 max-w-xl text-sm text-mist-500">
            Ambassadors see this beside your business name on the campaign page. It also
            sits in the portal header.
          </p>
          <p className="mt-2 text-[11px] text-mist-600">JPEG, PNG or WebP, up to 2 MB.</p>
          {canEdit && current ? (
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={busy}
              className="mt-3 text-xs text-mist-400 underline underline-offset-4 hover:text-crimson-300 disabled:opacity-50"
            >
              {busy ? "Saving…" : "Replace logo"}
            </button>
          ) : null}
          {canEdit ? (
            <input
              ref={inputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="sr-only"
              onChange={(e) => {
                onFiles(e.target.files);
                e.target.value = "";
              }}
            />
          ) : null}
        </div>
      </div>
      {error ? (
        <div className="mt-3">
          <ErrorNote>{error}</ErrorNote>
        </div>
      ) : null}
    </section>
  );
}
