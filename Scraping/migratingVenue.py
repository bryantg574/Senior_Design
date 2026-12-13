import re
import psycopg2
from psycopg2.extras import RealDictCursor
from geopy.geocoders import Nominatim
from geopy.extra.rate_limiter import RateLimiter
from geopy.exc import GeocoderTimedOut, GeocoderUnavailable, GeopyError
import os
from dotenv import load_dotenv

load_dotenv()  # Reads DB_HOST, DB_NAME, DB_USER, DB_PASSWORD, DB_PORT from .env

def get_db_connection():
    conn = psycopg2.connect(
        host=os.getenv("DB_HOST"),
        database=os.getenv("DB_NAME"),
        user=os.getenv("DB_USER"),
        password=os.getenv("DB_PASSWORD"),
        port=os.getenv("DB_PORT", "5432"),
        cursor_factory=RealDictCursor
    )
    return conn
def parse_venue_entries(raw_location: str):
    """Parses '||' separated showtimes/venues into individual dicts."""
    if not raw_location:
        return []

    entries = raw_location.split("||")
    parsed = []

    for entry in entries:
        entry = entry.strip()
        if not entry:
            continue

        # Extract URL
        url_match = re.search(r'https?://\S+', entry)
        ticket_url = url_match.group(0) if url_match else None

        # Remove URL from the name block
        cleaned_block = re.sub(r'https?://\S+', '', entry).strip()
        cleaned_block = cleaned_block.strip('[]').strip()

        # Split venue name from date/time if separated by '|'
        if '|' in cleaned_block:
            parts = cleaned_block.split('|', 1)
            venue_name = parts[0].strip()
            showtime_raw = parts[1].strip()
        else:
            venue_name = cleaned_block
            showtime_raw = None

        # Strip outer brackets, braces, and trailing punctuation
        venue_name = re.sub(r'[\[\]{}()<>"~]', '', venue_name).strip(' ,.-')

        if venue_name and len(venue_name) >= 3:
            parsed.append({
                "venue_name": venue_name,
                "showtime_raw": showtime_raw,
                "ticket_url": ticket_url
            })

    return parsed

def migrate_and_geocode():
    conn = get_db_connection()
    cur = conn.cursor()

    # Clear table before re-running migration
    cur.execute("TRUNCATE TABLE event_venues RESTART IDENTITY CASCADE;")
    conn.commit()

    cur.execute("SELECT id, location_name FROM events WHERE location_name IS NOT NULL;")
    events = cur.fetchall()
    print(f"Loaded {len(events)} events to parse.")

    # 10-second timeout avoids dropouts on slow responses
    geolocator = Nominatim(
        user_agent="bryant_senior_project_events",
        timeout=10
    )

    # RateLimiter set to 1.2s delay with automatic retries for timeouts
    geocode = RateLimiter(
        geolocator.geocode,
        min_delay_seconds=1.2,
        max_retries=3,
        error_wait_seconds=2.0,
        swallow_exceptions=False
    )

    # In-memory coordinate cache: venue_name -> (latitude, longitude) or None
    geo_cache = {}

    for event_idx, event in enumerate(events, start=1):
        event_id = event['id']
        raw_loc = event['location_name']
        venues = parse_venue_entries(raw_loc)

        for v in venues:
            v_name = v['venue_name']

            # Geocode unique venues only
            if v_name not in geo_cache:
                queries = [
                    f"{v_name}, Los Angeles, CA",
                    f"{v_name}, California",
                    v_name
                ]
                coords = None
                for q in queries:
                    try:
                        loc = geocode(q)
                        if loc:
                            coords = (loc.latitude, loc.longitude)
                            break
                    except (GeocoderTimedOut, GeocoderUnavailable, GeopyError) as err:
                        print(f"Notice: Geocoder skipped attempt for '{q}' ({err})")
                        continue
                    except Exception as err:
                        print(f"Unexpected error during '{q}': {err}")
                        continue

                geo_cache[v_name] = coords
                status = f"-> {coords}" if coords else "-> NOT FOUND"
                print(f"[{event_idx}/{len(events)}] Geocoded '{v_name}' {status}")

            coords = geo_cache[v_name]

            if coords:
                lat, lon = coords
                cur.execute("""
                    INSERT INTO event_venues (event_id, venue_name, showtime_raw, ticket_url, geom)
                    VALUES (%s, %s, %s, %s, ST_SetSRID(ST_MakePoint(%s, %s), 4326)::geography);
                """, (event_id, v_name, v['showtime_raw'], v['ticket_url'], lon, lat))
            else:
                cur.execute("""
                    INSERT INTO event_venues (event_id, venue_name, showtime_raw, ticket_url, geom)
                    VALUES (%s, %s, %s, %s, NULL);
                """, (event_id, v_name, v['showtime_raw'], v['ticket_url']))

        conn.commit()

    cur.close()
    conn.close()
    print("\nMigration and geocoding complete!")

if __name__ == "__main__":
    migrate_and_geocode()