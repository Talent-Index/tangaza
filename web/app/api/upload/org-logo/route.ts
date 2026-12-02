import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { mkdir, writeFile } from "fs/promises";
import path from "path";
import { ORG_ACTIONS } from "@/lib/org-action";
import { setOrgLogo } from "@/lib/store";
import { requireApprover } from "@/lib/verify";

const MAX_BYTES = 2 * 1024 * 1024;
const ALLOWED: Record<string, "jpg" | "png" | "webp"> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export const dynamic = "force-dynamic";

/**
 * Stores a business logo the same way a campaign cover is stored: Cloudinary when
 * the unsigned preset is configured, otherwise a file under public/org-logos/.
 *
 * JPEG, PNG or WebP, up to 2 MB. The upload itself is approver-signed (org.logo)
 * and writes the URL onto the business in the same request. Clearing the logo is
 * PATCH /api/org with the same action.
 */
export async function POST(req: NextRequest) {
  const form = await req.formData();
  const file = form.get("file");
  const orgId = String(form.get("orgId") ?? "");

  if (!orgId) {
    return NextResponse.json({ error: "orgId is required" }, { status: 400 });
  }
  if (!file || !(file instanceof File)) {
    return NextResponse.json({ error: "file is required" }, { status: 400 });
  }

  const ext = ALLOWED[file.type];
  if (!ext) {
    return NextResponse.json({ error: "Use a JPEG, PNG, or WebP image" }, { status: 400 });
  }
  if (file.size <= 0 || file.size > MAX_BYTES) {
    return NextResponse.json({ error: "Image must be under 2 MB" }, { status: 400 });
  }

  const bytes = await file.arrayBuffer();
  const buffer = Buffer.from(bytes);
  if (buffer.length > MAX_BYTES || sniff(buffer) !== ext) {
    return NextResponse.json({ error: "Use a JPEG, PNG, or WebP image" }, { status: 400 });
  }

  const auth = await requireApprover({
    orgId,
    address: String(form.get("address") ?? ""),
    action: ORG_ACTIONS.orgLogo,
    ts: Number(form.get("ts")),
    signature: String(form.get("signature") ?? ""),
  });
  if (!auth.ok) {
    return NextResponse.json({ error: auth.reason }, { status: 401 });
  }

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const preset = process.env.CLOUDINARY_UPLOAD_PRESET;

  if (cloudName && preset) {
    const body = new FormData();
    body.append("file", new Blob([buffer], { type: file.type }), file.name || "logo");
    body.append("upload_preset", preset);

    const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
      method: "POST",
      body,
    });

    const json = (await res.json()) as { secure_url?: string; error?: { message?: string } };
    if (!res.ok || !json.secure_url) {
      return NextResponse.json(
        { error: json.error?.message ?? "Cloudinary upload failed" },
        { status: 500 }
      );
    }

    return save(orgId, json.secure_url);
  }

  const name = `${randomUUID()}.${ext}`;
  const dir = path.join(process.cwd(), "public", "org-logos");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), buffer);

  return save(orgId, `/org-logos/${name}`);
}

async function save(orgId: string, url: string) {
  try {
    await setOrgLogo(orgId, url);
  } catch (err) {
    console.error("[org logo]", err);
    return NextResponse.json({ error: "Could not save the logo" }, { status: 500 });
  }
  return NextResponse.json({ url });
}

function sniff(bytes: Buffer): "jpg" | "png" | "webp" | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  return null;
}
