import argparse
import json
import math
import os
import re
import unicodedata
from datetime import date, datetime
from pathlib import Path
from uuid import UUID, uuid5


# Keep this constant fixed so future imports reproduce the same internal keys.
IMPORT_NAMESPACE = UUID("7c3e8967-f283-4694-93e4-ade38d983b8e")
STATE_CODES = set("""
    AK AL AR AZ CA CO CT DC DE FL GA HI IA ID IL IN KS KY LA MA MD ME MI MN MO MS
    MT NC ND NE NH NJ NM NV NY OH OK OR PA RI SC SD TN TX UT VA VT WA WI WV WY
""".split())
ZIP_SUFFIX = re.compile(r"(?:^|(?<=[,\s]))(\d{5}(?:-\d{4})?)$")
STATE_SUFFIX = re.compile(r"(?:^|(?<=[,\s]))(California|[a-z]{2})$", re.IGNORECASE)
UNIT_PART = re.compile(r"^(?:#|(?:apt|bldg|floor|rm|ste|suite|unit)\.?\s)", re.IGNORECASE)
TMDB_POSTER_PATH = re.compile(r"/?[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)", re.IGNORECASE)
TMDB_POSTER_BASE = "https://image.tmdb.org/t/p/w500/"

VENUE_UPSERT = """
INSERT INTO venues AS existing (
    import_key, name, normalized_name, street_address, city, state, zip_code,
    latitude, longitude, location
)
VALUES (
    %(key)s, %(name)s, %(normalized_name)s, %(street_address)s, %(city)s, %(state)s,
    %(zip_code)s, %(latitude)s, %(longitude)s,
    ST_SetSRID(
        ST_MakePoint(%(longitude)s::double precision, %(latitude)s::double precision),
        4326
    )::geography
)
ON CONFLICT (import_key) DO UPDATE SET
    name = EXCLUDED.name,
    normalized_name = EXCLUDED.normalized_name,
    street_address = COALESCE(EXCLUDED.street_address, existing.street_address),
    city = COALESCE(EXCLUDED.city, existing.city),
    state = COALESCE(EXCLUDED.state, existing.state),
    zip_code = COALESCE(EXCLUDED.zip_code, existing.zip_code),
    latitude = COALESCE(EXCLUDED.latitude, existing.latitude),
    longitude = COALESCE(EXCLUDED.longitude, existing.longitude),
    location = COALESCE(EXCLUDED.location, existing.location)
"""

EVENT_UPSERT = """
INSERT INTO events AS existing (
    import_key, title, normalized_title, categories, description, poster_url
)
VALUES (
    %(key)s, %(title)s, %(normalized_title)s, %(categories)s, %(description)s, %(poster_url)s
)
ON CONFLICT (import_key) DO UPDATE SET
    title = EXCLUDED.title,
    normalized_title = EXCLUDED.normalized_title,
    categories = EXCLUDED.categories,
    description = COALESCE(EXCLUDED.description, existing.description),
    poster_url = COALESCE(EXCLUDED.poster_url, existing.poster_url)
"""

POSTER_UPDATE = """
UPDATE events
SET poster_url = %(tmdb_poster_url)s
WHERE import_key = %(key)s
  AND poster_url IS DISTINCT FROM %(tmdb_poster_url)s
"""

OCCURRENCE_UPSERT = """
INSERT INTO occurrences (
    import_key, event_id, venue_id, venue_name, local_date, start_time, end_time,
    ticket_url, alternate_ticket_urls, price, schedule_note, is_wide_release
)
VALUES (
    %(key)s, %(event_id)s, %(venue_id)s, %(venue_name)s, %(local_date)s,
    %(start_time)s, %(end_time)s, %(ticket_url)s, %(alternate_ticket_urls)s,
    %(price)s, %(schedule_note)s, %(is_wide_release)s
)
ON CONFLICT (import_key) DO UPDATE SET
    event_id = EXCLUDED.event_id,
    venue_id = EXCLUDED.venue_id,
    venue_name = EXCLUDED.venue_name,
    local_date = EXCLUDED.local_date,
    start_time = EXCLUDED.start_time,
    end_time = EXCLUDED.end_time,
    ticket_url = EXCLUDED.ticket_url,
    alternate_ticket_urls = EXCLUDED.alternate_ticket_urls,
    price = EXCLUDED.price,
    schedule_note = EXCLUDED.schedule_note,
    is_wide_release = EXCLUDED.is_wide_release
"""


def clean_text(value):
    return value.strip() or None if isinstance(value, str) else None


def normalized(value):
    folded = unicodedata.normalize("NFKD", value.casefold())
    return " ".join(re.findall(r"\w+", "".join(c for c in folded if not unicodedata.combining(c))))


def import_key(table, identifier):
    return uuid5(IMPORT_NAMESPACE, f"{table}:{identifier}")


def timestamp(value):
    if value is None:
        return None
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.utcoffset() is None:
        raise ValueError(f"Timestamp requires a UTC offset: {value!r}")
    return parsed


def split_address(address):
    """Separate explicit address components and leave ambiguous fields empty."""
    if not address:
        return dict.fromkeys(("street_address", "city", "state", "zip_code"))

    remaining = re.sub(r",\s*(?:USA|United States(?: of America)?)$", "", address, flags=re.IGNORECASE)
    zip_match = ZIP_SUFFIX.search(remaining)
    zip_code = zip_match[1] if zip_match else None
    if zip_match:
        remaining = remaining[:zip_match.start()].rstrip(" ,")

    state = None
    state_match = STATE_SUFFIX.search(remaining)
    if state_match and (zip_code or "," in remaining):
        token = state_match[1].upper()
        code = "CA" if token == "CALIFORNIA" else token
        # In these listings, LA can be an abbreviation for the city.
        if code in STATE_CODES and (code != "LA" or (zip_code or "").startswith(("70", "71"))):
            state = code
            remaining = remaining[:state_match.start()].rstrip(" ,")

    street, separator, city_candidate = remaining.rpartition(",")
    city_candidate = city_candidate.strip()
    if (separator and re.match(r"^\s*\d", street) and city_candidate
            and not any(char.isdigit() for char in city_candidate)
            and not UNIT_PART.match(city_candidate)):
        return {"street_address": street.strip(), "city": city_candidate, "state": state, "zip_code": zip_code}

    return {"street_address": remaining or None, "city": None, "state": state, "zip_code": zip_code}


def venue_fields(venue, wide_release):
    name = clean_text(venue.get("name"))
    address = clean_text(venue.get("address"))
    known_id = clean_text(venue.get("R_venue_id"))
    if wide_release or not name or not (known_id or address):
        return None

    latitude, longitude = venue.get("latitude"), venue.get("longitude")
    if latitude is not None and longitude is not None:
        if not (math.isfinite(latitude) and -90 <= latitude <= 90
                and math.isfinite(longitude) and -180 <= longitude <= 180):
            raise ValueError("Invalid venue coordinates")
    else:
        latitude = longitude = None

    # A verified catalog ID joins both sources else use the named street address.
    identity = f"verified:{known_id}" if known_id else f"address:{normalized(name)}:{normalized(address)}"
    return {
        "key": import_key("venue", identity),
        "name": name,
        "normalized_name": normalized(name),
        **split_address(address),
        "latitude": latitude,
        "longitude": longitude,
    }


def read_tmdb_posters(path):
    catalog = json.loads(path.read_bytes())
    if not isinstance(catalog, dict) or not isinstance(catalog.get("films"), list):
        raise ValueError("Expected a R export with a films array")

    posters = {}
    for film in catalog["films"]:
        if not isinstance(film, dict):
            raise ValueError("Expected film records to be JSON objects")
        tmdb_id = str(film.get("tmdbId", "")).strip()
        poster_path = clean_text(film.get("posterPath"))
        if tmdb_id.isdecimal() and poster_path and TMDB_POSTER_PATH.fullmatch(poster_path):
            posters[tmdb_id] = TMDB_POSTER_BASE + poster_path.lstrip("/")
    return posters


def prepare_import(rows, tmdb_posters=None):
    venues, events, occurrences = {}, {}, {}
    if not isinstance(rows, list):
        raise ValueError("Expected a JSON array of combined occurrences")
    tmdb_posters = tmdb_posters or {}

    for index, row in enumerate(rows, start=1):
        try:
            title = clean_text(row["title"])
            event_identifier = clean_text(row["event_key"])
            occurrence_identifier = clean_text(row["occurrence_key"])
            if not title or not event_identifier or not occurrence_identifier:
                raise ValueError("Missing title, event_key, or occurrence_key")

            key = import_key("occurrence", occurrence_identifier)
            if key in occurrences:
                raise ValueError(f"Duplicate occurrence_key: {occurrence_identifier}")

            wide_release = bool(row.get("is_wide_release"))
            venue = venue_fields(row["venue"], wide_release)
            venue_key = venue["key"] if venue else None
            if venue:
                stored = venues.setdefault(venue_key, venue)
                for field in ("street_address", "city", "state", "zip_code"):
                    if stored[field] is None:
                        stored[field] = venue[field]
                if stored["latitude"] is None and venue["latitude"] is not None:
                    stored["latitude"], stored["longitude"] = venue["latitude"], venue["longitude"]

            event_key = import_key("event", event_identifier)
            event = events.setdefault(event_key, {
                "key": event_key,
                "title": title,
                "normalized_title": normalized(title),
                "categories": [],
                "description": None,
                "poster_url": None,
                "tmdb_poster_url": None,
            })
            event["categories"] = list(dict.fromkeys(event["categories"] + row["categories"]))
            event["description"] = event["description"] or clean_text(row.get("description"))
            event["poster_url"] = event["poster_url"] or clean_text(row.get("image_url"))
            films = row.get("films") or []
            if len(films) == 1:
                event["tmdb_poster_url"] = (
                    event["tmdb_poster_url"] or tmdb_posters.get(str(films[0].get("tmdb_id")))
                )

            start, end = timestamp(row.get("starts_at")), timestamp(row.get("ends_at"))
            if start is not None and end is not None and end < start:
                raise ValueError("End time precedes start time")

            occurrences[key] = {
                "key": key,
                "event_key": event_key,
                "venue_key": venue_key,
                "venue_name": clean_text(row["venue"].get("name")),
                "local_date": date.fromisoformat(row["local_date"]),
                "start_time": start,
                "end_time": end,
                "ticket_url": clean_text(row.get("ticket_url")),
                "alternate_ticket_urls": row.get("alternate_ticket_urls", []),
                "price": clean_text(row.get("price_label")),
                "schedule_note": clean_text(row.get("schedule_note")) or clean_text(row.get("screening_note")),
                "is_wide_release": wide_release,
            }
        except (AttributeError, KeyError, TypeError, ValueError) as error:
            raise ValueError(f"Record {index}: {error}") from error

    for event in events.values():
        event["poster_url"] = event["tmdb_poster_url"] or event["poster_url"]
    return venues, events, occurrences


def import_records(cursor, venues, events, occurrences, venues_only=False):
    cursor.executemany(VENUE_UPSERT, list(venues.values()))
    if venues_only:
        return
    cursor.execute("SELECT import_key, id FROM venues WHERE import_key = ANY(%s::uuid[])", (list(venues),))
    venue_ids = dict(cursor.fetchall())

    cursor.executemany(EVENT_UPSERT, list(events.values()))
    cursor.execute("SELECT import_key, id FROM events WHERE import_key = ANY(%s::uuid[])", (list(events),))
    event_ids = dict(cursor.fetchall())

    cursor.executemany(OCCURRENCE_UPSERT, [
        {
            **row,
            "event_id": event_ids[row["event_key"]],
            "venue_id": venue_ids[row["venue_key"]] if row["venue_key"] is not None else None,
        }
        for row in occurrences.values()
    ])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="combined_event_occurrences.json")
    parser.add_argument("--dry-run", action="store_true", help="Validate and count rows without connecting")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--venues-only", action="store_true", help="Update only the venues table")
    mode.add_argument("--posters-only", action="store_true", help="Update only TMDB posters on existing events")
    parser.add_argument("--movie-data", type=Path, help="R movie JSON with its films catalog")
    args = parser.parse_args()
    if args.posters_only and not args.movie_data:
        parser.error("--posters-only requires --movie-data.")

    try:
        rows = json.loads(args.input.read_bytes())
        tmdb_posters = read_tmdb_posters(args.movie_data) if args.movie_data else {}
        venues, events, occurrences = prepare_import(rows, tmdb_posters)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Input validation failed: {error}\n")

    poster_updates = [event for event in events.values() if event["tmdb_poster_url"]]
    if args.posters_only:
        print(f"{len(poster_updates):,} events with a TMDB poster")
    elif args.venues_only:
        print(f"{len(venues):,} venues")
    else:
        print(f"{len(venues):,} venues, {len(events):,} events, {len(occurrences):,} occurrences")
        print(f"{sum(row['venue_key'] is None for row in occurrences.values()):,} occurrences with no venue ID")
    if args.dry_run:
        return

    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        parser.error("Set DATABASE_URL to your PostgreSQL connection string.")
    try:
        import psycopg
    except ImportError:
        parser.error('Install Psycopg with: py -m pip install "psycopg[binary]"')

    try:
        with psycopg.connect(database_url) as connection:
            with connection.cursor() as cursor:
                if args.posters_only:
                    cursor.executemany(POSTER_UPDATE, poster_updates)
                    posters_updated = cursor.rowcount
                else:
                    import_records(cursor, venues, events, occurrences, venues_only=args.venues_only)
    except psycopg.Error as error:
        # Avoid printing the connection string on connection failures.
        message = error.diag.message_primary or type(error).__name__
        parser.exit(1, f"Database import failed: {message}\n")
    if args.posters_only:
        print(f"{posters_updated:,} event posters updated.")
    else:
        print("Import committed.")


if __name__ == "__main__":
    main()
