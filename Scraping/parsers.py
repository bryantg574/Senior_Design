import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

LA_TZ = ZoneInfo("America/Los_Angeles")

# Matches: [AMC Santa Anita 16 | Nov 22, Sunday @ 3:00p] https://...
SHOWING_PATTERN = re.compile(
    r"\[(?P<venue>[^|\]]+)\|\s*(?P<month_day>[A-Za-z]+\s+\d+),\s*[A-Za-z]+\s*@\s*(?P<time>\d{1,2}:\d{2}[ap]m?)\]\s*(?P<url>\S+)",
    re.IGNORECASE,
)

def parse_showtimes(
    raw_location_str: str,
    runtime_minutes: int | None = None,
    fallback_year: int = 2026,
) -> list[dict]:
    """
    Splits a packed showtime string into a list of individual screening dicts.
    """
    if not raw_location_str or "||" not in raw_location_str and "[" not in raw_location_str:
        return []

    parsed_showings = []

    for chunk in raw_location_str.split("||"):
        match = SHOWING_PATTERN.search(chunk.strip())
        if not match:
            continue

        venue = match.group("venue").strip()
        month_day = match.group("month_day").strip()
        raw_time = match.group("time").strip().lower()
        url = match.group("url").strip()

        # Normalize "3:00p" -> "3:00pm"
        if raw_time.endswith(("a", "p")):
            raw_time += "m"

        # Extract year from URL (e.g., /2026-11-22/) if available
        year_match = re.search(r"/(20\d{2})-\d{2}-\d{2}/", url)
        year = int(year_match.group(1)) if year_match else fallback_year

        dt_naive = datetime.strptime(f"{year} {month_day} {raw_time}", "%Y %b %d %I:%M%p")
        start_time = dt_naive.replace(tzinfo=LA_TZ)

        # Estimate end_time if TMDB runtime is known (+15 min trailer buffer)
        end_time = (
            start_time + timedelta(minutes=runtime_minutes + 15)
            if runtime_minutes
            else None
        )

        parsed_showings.append({
            "venue_name": venue,
            "start_time": start_time,
            "end_time": end_time,
            "source_url": url,
        })

    return parsed_showings