import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def clean_text(value):
    if isinstance(value, str):
        return value.strip() or None
    return None


def parse_timestamp(value, field):
    timestamp = datetime.fromisoformat(value)
    if timestamp.utcoffset() is None:
        raise ValueError(f"{field} needs a UTC offset")
    return timestamp


def as_utc(timestamp):
    return timestamp.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def clean_event(raw):
    source_id = clean_text(raw.get("id"))
    title = clean_text(raw.get("title"))
    if not source_id or not title:
        raise ValueError("Missing event ID or title")

    timezone_name = raw["timezone"]
    start = parse_timestamp(raw["startDate"], "startDate")
    end = parse_timestamp(raw["endDate"], "endDate")
    starts_at = as_utc(start) if raw["hasStartTime"] and not raw["startTimeEstimated"] else None
    ends_at = as_utc(end) if raw["hasEndTime"] and not raw["endTimeEstimated"] else None
    if starts_at and ends_at and end < start:
        raise ValueError("Confirmed end time precedes the start time")

    price_label = clean_text(raw.get("price"))
    amount = raw["priceNumeric"]
    if raw["isFreePrice"]:
        price_amount, is_free = 0, True
    elif price_label and amount > 0:
        price_amount, is_free = amount, False
    else:
        price_amount, is_free = None, None

    ticket_url = clean_text((raw.get("ticketLink") or {}).get("href"))
    if ticket_url:
        parsed_url = urlsplit(ticket_url)
        if parsed_url.scheme not in {"http", "https"} or not parsed_url.netloc:
            raise ValueError("Ticket link needs an absolute HTTP or HTTPS URL")

    slug = clean_text(raw.get("slug"))
    return {
        "source": "M",
        "source_record_id": source_id,
        #delted url 
        "source_url": f"M{quote(slug, safe='')}" if slug else None,
        "title": title,
        "description": clean_text(raw.get("longDescription")) or clean_text(raw.get("description")),
        "categories": list(dict.fromkeys(
            name for category in raw["categories"] if (name := clean_text(category.get("name")))
        )),
        "image_url": clean_text(raw.get("imageUrl")),
        "venue_name": clean_text(raw.get("venueName")),
        "venue_address": clean_text(raw.get("venueAddress")),
        "reported_venue_id": clean_text(raw.get("venueId")),
        "reported_venue_location": clean_text(raw.get("venueLocation")),
        "local_date": start.astimezone(ZoneInfo(timezone_name)).date().isoformat(),
        "timezone": timezone_name,
        "starts_at": starts_at,
        "ends_at": ends_at,
        "schedule_note": clean_text(raw.get("displayTime")),
        "price_label": price_label,
        "price_amount": price_amount,
        "price_currency": "USD" if price_amount is not None else None,
        "is_free": is_free,
        "ticket_url": ticket_url,
    }


def clean_export(raw_events):
    if not isinstance(raw_events, list):
        raise ValueError("Expected a JSON array from the M scraper")

    by_id = {}
    for index, raw in enumerate(raw_events, start=1):
        if not isinstance(raw, dict):
            raise ValueError(f"Event {index}: expected a JSON object")
        try:
            event = clean_event(raw)
        except (AttributeError, KeyError, TypeError, ValueError, ZoneInfoNotFoundError) as error:
            raise ValueError(f"Event {index} (ID {raw.get('id')}): {error}") from error

        source_id = event["source_record_id"]
        previous = by_id.get(source_id)
        if previous is not None and previous != event:
            raise ValueError(f"Conflicting records for M ID {source_id}")
        by_id[source_id] = event

    return sorted(by_id.values(), key=lambda event: (
        event["local_date"],
        event["starts_at"] is None,
        event["starts_at"] or "",
        event["source_record_id"],
    ))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="Raw M JSON export")
    parser.add_argument("--output", type=Path, default=Path("M_events_clean.json"))
    args = parser.parse_args()

    if args.input.resolve() == args.output.resolve():
        parser.error("Choose a separate output path to preserve the raw M export.")

    try:
        raw_events = json.loads(args.input.read_bytes())
        cleaned = clean_export(raw_events)
        serialized = json.dumps(cleaned, ensure_ascii=False, indent=2, allow_nan=False)
        args.output.write_text(serialized + "\n", encoding="utf-8")
    except (OSError, ValueError) as error:
        parser.exit(1, f"Cleanup failed: {error}\n")

    print(f"Saved {len(cleaned):,} cleaned M events to {args.output.resolve()}")
    print(f"No confirmed start time: {sum(event['starts_at'] is None for event in cleaned):,}")
    print(f"No venue address: {sum(event['venue_address'] is None for event in cleaned):,}")
    print(f"Ticket links preserved: {sum(event['ticket_url'] is not None for event in cleaned):,}")


if __name__ == "__main__":
    main()
