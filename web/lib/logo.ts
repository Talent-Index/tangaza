/**
 * A logo URL safe to store and render.
 *
 * Empty clears it. Files this app saved are `/org-logos/<name>`. Anything else must
 * be an http(s) link (Cloudinary, or a URL the business pasted).
 */
export function normalizeLogoUrl(value: unknown): string | null | { error: string } {
  if (value === null) return null;
  if (typeof value !== "string") return { error: "logoUrl must be text" };
  const url = value.trim();
  if (!url) return null;
  if (url.length > 2048) return { error: "Logo link must be 2048 characters or fewer" };
  if (/^\/org-logos\/[A-Za-z0-9._-]+$/.test(url)) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { error: "Logo link must be an http(s) URL" };
    }
    return url;
  } catch {
    return { error: "Logo link must be an http(s) URL" };
  }
}
