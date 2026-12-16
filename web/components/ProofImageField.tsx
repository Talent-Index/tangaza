"use client";

import { useRef, useState } from "react";
import { Spinner } from "@/components/ui";

/** What /api/upload/proof accepts, from lib/upload.ts — kept in step with it. */
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

/**
 * Longest edge we send. A receipt, an M-Pesa confirmation or a shopfront is perfectly
 * readable at this size on the approvals queue, and it brings a phone photo inside the
 * upload limit without the member doing anything.
 */
const MAX_EDGE = 1600;

/**
 * Re-draw an oversized photo small enough to send.
 *
 * A modern phone's rear camera writes 3-8 MB JPEGs, so the normal case — a member
 * photographing their receipt at the counter — was over the 4 MB limit, and a member
 * standing in a gym cannot resize a photo on a phone. Shrinking it here is the only
 * recovery that does not ask them to go and find a computer.
 *
 * GIFs are sent untouched because a canvas would flatten an animation to one frame, and
 * anything the browser cannot decode is sent as it came so the server still gets a say.
 */
async function withinUploadLimit(file: File): Promise<File> {
  if (file.size <= MAX_UPLOAD_BYTES) return file;
  if (file.type === "image/gif") return file;
  if (typeof createImageBitmap !== "function") return file;

  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85)
    );
    if (!blob || blob.size >= file.size) return file;

    const name = file.name.replace(/\.[^.]*$/, "") || "proof";
    return new File([blob], `${name}.jpg`, { type: "image/jpeg" });
  } catch {
    return file;
  }
}

/**
 * Advocate-facing image proof: snap or pick a photo (receipt, items bought, your visit),
 * it uploads and becomes a link the business can open from the approval queue.
 */
export function ProofImageField({
  value,
  onChange,
}: {
  value: string;
  onChange: (url: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function upload(original: File) {
    setError(null);
    setUploading(true);
    try {
      const file = await withinUploadLimit(original);
      if (file.size > MAX_UPLOAD_BYTES) {
        throw new Error(
          "That photo is over 4 MB and we couldn’t shrink it. Take a new one, or send a screenshot of it instead."
        );
      }

      const body = new FormData();
      body.append("file", file);
      const res = await fetch("/api/upload/proof", { method: "POST", body });
      // A body the host rejects before our function runs comes back as HTML, not JSON,
      // and parsing it threw a SyntaxError that the field then printed verbatim — the
      // member read "Unexpected token 'R', "Request En"... is not valid JSON" under the
      // upload box and had no idea the photo was simply too big.
      const json = (await res.json().catch(() => null)) as
        | { url?: string; error?: string }
        | null;
      if (!res.ok || !json?.url) {
        throw new Error(
          json?.error ??
            (res.status === 413
              ? "That photo is too big to send — it has to be under 4 MB."
              : "Could not upload the photo. Check your connection and try again.")
        );
      }
      onChange(json.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div className="space-y-2">
      {/*
        No `capture` attribute. With it, Android Chrome and iOS Safari open the rear
        camera straight away and never offer the gallery — so the proof Kenyan members
        actually have, an M-Pesa confirmation screenshot already on the phone, could not
        be attached at all, while this button and the field's help text both say
        "upload". `accept="image/*"` alone still offers the camera.
      */}
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) upload(file);
        }}
      />

      {value ? (
        <div className="relative overflow-hidden rounded-xl border border-ink-700">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={value} alt="Your proof" className="max-h-72 w-full object-contain bg-ink-900" />
          <button
            type="button"
            onClick={() => onChange("")}
            className="absolute right-2 top-2 rounded-full bg-ink-950/80 px-2 py-1 text-xs text-mist-300 hover:text-white"
          >
            Replace
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
          className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-ink-600 bg-ink-850 px-4 py-6 text-sm text-mist-400 transition hover:border-crimson-500 hover:text-mist-200 disabled:opacity-60"
        >
          {uploading ? (
            <>
              <Spinner className="size-4" /> Uploading…
            </>
          ) : (
            <>📷 Take or upload a photo</>
          )}
        </button>
      )}

      {error ? <p className="text-xs text-crimson-300">{error}</p> : null}
    </div>
  );
}
