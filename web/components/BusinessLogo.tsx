"use client";

import { useState } from "react";

/**
 * A business logo. Renders nothing (or `fallback`) when there is no URL or the
 * file fails to load, so a business without a logo keeps the layout it has today.
 */
export function BusinessLogo({
  src,
  className,
  fallback = null,
  onError,
}: {
  src?: string | null;
  className?: string;
  fallback?: React.ReactNode;
  onError?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <>{fallback}</>;
  return (
    // A logo can be a file we stored or a link the business pasted, so it is a plain img.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      className={className}
      onError={() => {
        setFailed(true);
        onError?.();
      }}
    />
  );
}
