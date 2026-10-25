import argparse
import json
import os
import re
import sys
import time
from datetime import date, datetime, time as clock_time, timedelta
from pathlib import Path
from tempfile import NamedTemporaryFile
from zoneinfo import ZoneInfo

import httpx


URL = "M"
CITY_ID = "f14799ae-7295-476d-9e73-5e60e0da1f10"
TIMEZONE = "America/Los_Angeles"
PAGE_SIZE = 18

# Copy these values from the anytime POST's Request Headers in DevTools.
NEXT_ACTION = "4079a9e9b05350f54216e1501f01c89659fed7d78e"
NEXT_ROUTER_STATE_TREE = (
    "%5B%22%22%2C%7B%22children%22%3A%5B%22events%22%2C%7B%22children%22%3A%5B%5B%22params%22%2C%22los-angeles%2Fanytime%22%2C%22oc%22%5D%2C%7B%22children%22%3A%5B%22__PAGE__%22%2C%7B%7D%2Cnull%2Cnull%5D%7D%2Cnull%2Cnull%5D%7D%2Cnull%2Cnull%5D%2C%22footer%22%3A%5B%22(slot)%22%2C%7B%22children%22%3A%5B%22events%22%2C%7B%22children%22%3A%5B%5B%22params%22%2C%22los-angeles%2Fanytime%22%2C%22oc%22%5D%2C%7B%22children%22%3A%5B%22__PAGE__%22%2C%7B%7D%2Cnull%2Cnull%5D%7D%2Cnull%2Cnull%5D%7D%2Cnull%2Cnull%5D%7D%2Cnull%2Cnull%5D%7D%2Cnull%2Cnull%2Ctrue%5D"
)


def resolve_text_records(value, text_records):
    """Expand references to separately encoded text in the event batch."""
    if isinstance(value, dict):
        return {key: resolve_text_records(item, text_records) for key, item in value.items()}
    if isinstance(value, list):
        return [resolve_text_records(item, text_records) for item in value]
    if isinstance(value, str) and value.startswith("$"):
        if value.startswith("$$"):
            return value[1:]
        return text_records.get(value[1:], value)
    return value


def parse_M_page(response_body):
    """Read newline-delimited JSON and byte-length-prefixed text records."""
    record_header = re.compile(rb"([0-9a-f]+):(?:T([0-9a-f]+),)?")
    text_records = {}
    batch = None
    offset = 0

    while offset < len(response_body):
        header = record_header.match(response_body, offset)
        if header is None:
            break
        record_id, text_length = header.groups()
        start = header.end()

        if text_length is not None:
            offset = start + int(text_length, 16)
            if offset > len(response_body):
                raise ValueError("Truncated text record in the event response.")
            text_records[record_id.decode("ascii")] = response_body[start:offset].decode("utf-8")
            continue

        end = response_body.find(b"\n", start)
        if end == -1:
            end = len(response_body)
        offset = end + 1
        payload = response_body[start:end]
        if not payload.startswith(b"{"):
            continue
        try:
            record = json.loads(payload)
        except json.JSONDecodeError:
            continue

        if isinstance(record.get("events"), list) and isinstance(
            record.get("pagination"), dict
        ):
            batch = record

    if batch is not None:
        return resolve_text_records(batch, text_records)

    raise ValueError("No event batch found in the response.")


def build_filters(start_date, end_date, category_id, search):
    zone = ZoneInfo(TIMEZONE)
    start = datetime.combine(start_date, clock_time.min, tzinfo=zone)
    end_exclusive = datetime.combine(
        end_date + timedelta(days=1), clock_time.min, tzinfo=zone
    )
    return {
        "cityId": CITY_ID,
        "categoryId": category_id,
        "startDate": int(start.timestamp()),
        "endDate": int(end_exclusive.timestamp()) - 1,
        "timezone": TIMEZONE,
        "datePeriodId": "anytime",
        "limit": PAGE_SIZE,
        "search": search,
    }


def fetch_pages(client, headers, filters, start_page, max_pages, delay, output):
    page = start_page
    pages_fetched = 0

    while max_pages is None or pages_fetched < max_pages:
        body = json.dumps([{**filters, "page": page}])
        response = client.post(URL, headers=headers, content=body)
        response.raise_for_status()

        try:
            batch = parse_M_page(response.content)
        except ValueError as error:
            dump_path = output.with_name(f"{output.stem}.page-{page}.response.txt")
            content_type = response.headers.get("content-type", "unknown")
            details = f"Page {page}: HTTP {response.status_code}, {content_type}"
            try:
                dump_path.write_bytes(response.content)
            except OSError as dump_error:
                raise ValueError(f"{details}. Could not write {dump_path}: {dump_error}") from error
            raise ValueError(
                f"{details}. {error} Raw response saved to {dump_path}"
            ) from error

        pagination = batch["pagination"]
        returned_page = pagination.get("page")
        if returned_page != page:
            raise ValueError(f"Requested page {page}, got {returned_page!r}.")

        has_next = pagination.get("hasNext")
        if not isinstance(has_next, bool):
            raise ValueError(f"Page {page} is missing a valid hasNext value.")

        for event in batch["events"]:
            event_id = event.get("id")
            if not isinstance(event_id, str) or not event_id:
                raise ValueError(f"Page {page} contains an event without an ID.")

        yield page, batch["events"]

        pages_fetched += 1
        if not has_next or pages_fetched == max_pages:
            break

        page += 1
        time.sleep(delay)

def write_events(output, events_by_id):
    """Replace the destination only after a complete JSON file has been written."""
    temporary_path = None
    try:
        with NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=output.parent, delete=False
        ) as temporary_file:
            temporary_path = Path(temporary_file.name)
            json.dump(list(events_by_id.values()), temporary_file, ensure_ascii=False, indent=2)
            temporary_file.write("\n")
        temporary_path.replace(output)
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start-page", type=int, default=1)
    page_limit = parser.add_mutually_exclusive_group()
    page_limit.add_argument("--max-pages", type=int, default=2)
    page_limit.add_argument("--all-pages", action="store_true")
    parser.add_argument("--start-date", type=date.fromisoformat, metavar="YYYY-MM-DD")
    parser.add_argument("--end-date", type=date.fromisoformat, metavar="YYYY-MM-DD")
    parser.add_argument("--category-id", default="anything")
    parser.add_argument("--search", default="")
    parser.add_argument("--delay", type=float, default=1.0, help="Seconds between requests")
    parser.add_argument("--output", type=Path, default=Path("M_events.json"))
    args = parser.parse_args()

    if args.start_page < 1 or args.max_pages < 1 or args.delay < 0:
        parser.error("Page numbers must be positive and delay must be nonnegative.")

    start_date = args.start_date or datetime.now(ZoneInfo(TIMEZONE)).date()
    end_date = args.end_date or start_date + timedelta(days=365)
    if end_date < start_date:
        parser.error("--end-date must be on or after --start-date.")

    action = os.environ.get("M_NEXT_ACTION", NEXT_ACTION).strip()
    if not action:
        parser.error("Paste the Next-Action value from DevTools into NEXT_ACTION at the top of this script.")

    headers = {
        "Next-Action": action,
        "Accept": os.environ.get("M_ACCEPT", "text/x-component"),
        "Content-Type": os.environ.get("M_CONTENT_TYPE", "text/plain;charset=UTF-8"),
        "Origin": "M",
        "Referer": URL,
    }
    router_state = os.environ.get("M_ROUTER_STATE", NEXT_ROUTER_STATE_TREE).strip()
    if router_state:
        headers["Next-Router-State-Tree"] = router_state

    filters = build_filters(start_date, end_date, args.category_id, args.search)
    max_pages = None if args.all_pages else args.max_pages
    events_by_id = {}
    output = args.output.expanduser().absolute()
    print(f"Output file: {output}", flush=True)

    try:
        output.parent.mkdir(parents=True, exist_ok=True)
        with httpx.Client(timeout=30) as client:
            for page, events in fetch_pages(
                client, headers, filters, args.start_page, max_pages, args.delay, output
            ):
                previous_count = len(events_by_id)
                events_by_id.update((event["id"], event) for event in events)
                new_count = len(events_by_id) - previous_count
                print(f"Page {page}: {len(events)} events, {new_count} new", flush=True)
        write_events(output, events_by_id)
    except (httpx.HTTPError, ValueError, OSError, KeyboardInterrupt) as error:
        interrupted = isinstance(error, KeyboardInterrupt)
        message = "Import interrupted." if interrupted else f"Import failed: {error}"
        print(message, file=sys.stderr)
        if events_by_id:
            partial = output.with_name(f"{output.stem}.partial{output.suffix or '.json'}")
            try:
                write_events(partial, events_by_id)
                print(f"Saved {len(events_by_id)} events to {partial}", file=sys.stderr)
            except OSError as save_error:
                print(f"Could not save {partial}: {save_error}", file=sys.stderr)
        return 130 if interrupted else 1

    print(f"Saved {len(events_by_id)} unique events to {output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
