'use client';

import { useEffect, useState } from 'react';

/**
 * Hydration-safe timestamp. The server renders in its own zone (UTC in the
 * container) while the browser uses the user's zone, so formatting with the
 * default zone makes the first client render differ from the HTML (React
 * #425/#422). Both the server pass and the first client pass therefore use an
 * explicit UTC zone; after mount the text switches to the user's local time.
 */
export function LocalTime({
  iso,
  timeOnly = false,
}: {
  iso: string;
  timeOnly?: boolean;
}) {
  const [local, setLocal] = useState(false);
  useEffect(() => setLocal(true), []);
  const date = new Date(iso);
  const opts = local ? undefined : { timeZone: 'UTC' };
  const text = Number.isNaN(date.getTime())
    ? iso
    : timeOnly
      ? date.toLocaleTimeString('uk-UA', opts)
      : date.toLocaleString('uk-UA', opts);
  return <time dateTime={iso}>{text}</time>;
}
