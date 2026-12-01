

const dateFormat = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

const showtimeFormat = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "America/Los_Angeles",
});

export function formatShowtime(screening) {
  if (screening?.start_time) {
    const parsed = new Date(screening.start_time);
    if (!Number.isNaN(parsed.getTime())) {
      return showtimeFormat.format(parsed);
    }
  }

  if (screening?.local_date) {
    const parsedDate = new Date(`${screening.local_date}T00:00:00Z`);
    if (!Number.isNaN(parsedDate.getTime())) {
      return `${dateFormat.format(parsedDate)} · Time TBA`;
    }
  }

  return "Date and time TBA";
}

/** Validate and return a safe https URL, or null. */
export function webUrl(value) {
  if (!value) return null;

  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** Format an event price value for display or null when absent. */
export function formatPrice(price) {
  if (price === null || price === undefined || String(price).trim() === "") return null;
  if (/^0(?:\.0+)?$/.test(String(price))) return "Free";
  return /^\d+(?:\.\d+)?$/.test(String(price)) ? `$${price}` : price;
}

/** Stable identifier for a specific screening occurrence. */
export function screeningKey(screening, fallbackIndex = 0) {
  return String(
    screening?.occurrence_id ??
      screening?.id ??
      `${screening?.local_date || "tba"}-${screening?.venue_name || fallbackIndex}`
  );
}

/** Deterministic 32bit hash for stable session seeded shuffling. */
export function seededScore(seed, value) {
  const input = `${seed}:${String(value)}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Share via Web Share API when available, otherwise copy text and URL to clipboard.
 * Returns suggested, copied, or null when canceled by the user.
 */
export async function shareOrCopyEvent({ title, text, url }) {
  if (typeof navigator !== "undefined" && navigator.share) {
    try {
      await navigator.share({ title, text, url });
      return "suggested";
    } catch (err) {
      if (err?.name === "AbortError") {
        return null;
      }
      throw err;
    }
  }

  const fullText = [text, url].filter(Boolean).join(" ");
  await navigator.clipboard.writeText(fullText);
  return "copied";
}

const LA_DAY_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Return true when a local event occurrence has not passed nowMs. */
export function isOccurrenceActive(occurrence, nowMs = Date.now()) {
  if (!occurrence || occurrence.kind === "movie") return true;

  if (occurrence.visible_until) {
    const cutoff = Date.parse(occurrence.visible_until);
    if (Number.isFinite(cutoff)) return cutoff > nowMs;
  }

  if (occurrence.start_time) {
    const cutoff = Date.parse(occurrence.start_time);
    if (Number.isFinite(cutoff)) return cutoff > nowMs;
  }

  if (occurrence.local_date) {
    const todayLa = LA_DAY_FMT.format(new Date(nowMs));
    return String(occurrence.local_date) >= todayLa;
  }

  return true;
}
