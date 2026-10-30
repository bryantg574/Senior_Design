import re
import psycopg2
from psycopg2.extras import RealDictCursor
from geopy.geocoders import Nominatim
from geopy.extra.rate_limiter import RateLimiter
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
def clean_location_name(raw_name: str) -> str:
    if not raw_name:
        return ""

    #Strip URLs
    text = re.sub(r'https?://\S+|www\.\S+', '', raw_name)

    # Split on common scraped dividers 
    if '|' in text:
        text = text.split('|')[0]

    #Strip brackets, quotes, braces, and extra punctuation
    text = re.sub(r'[\[\]{}()<>"~]', '', text)

    #Remove leftover date/time phrases if still attached
    text = re.sub(r'\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b.*', '', text, flags=re.IGNORECASE)

    #Collapse spaces and strip ends
    text = re.sub(r'\s+', ' ', text).strip(' ,.-')
    return text

def geocode_venues():
    conn = get_db_connection()
    cur = conn.cursor()

    # Fetch unique raw venue strings where geom is still null
    cur.execute("""
        SELECT DISTINCT location_name 
        FROM events 
        WHERE geom IS NULL 
          AND location_name IS NOT NULL 
          AND TRIM(location_name) != '';
    """)
    rows = cur.fetchall()
    print(f"Total raw venue strings to process: {len(rows)}")

    geolocator = Nominatim(user_agent="senior_project_event_recommender")
    geocode = RateLimiter(geolocator.geocode, min_delay_seconds=1.1)

    # Cache cleaned names to avoid hitting the API multiple times for identical venues
    cleaned_cache = {}

    for idx, row in enumerate(rows, start=1):
        raw_venue = row['location_name']
        cleaned_venue = clean_location_name(raw_venue)

        if not cleaned_venue or len(cleaned_venue) < 3:
            print(f"[{idx}/{len(rows)}] Skipped invalid location: '{raw_venue}'")
            continue

        # Check in-memory cache first
        if cleaned_venue in cleaned_cache:
            coords = cleaned_cache[cleaned_venue]
            if coords:
                lat, lon = coords
                cur.execute("""
                    UPDATE events
                    SET geom = ST_SetSRID(ST_MakePoint(%s, %s), 4326)::geography
                    WHERE location_name = %s;
                """, (lon, lat, raw_venue))
                conn.commit()
                print(f"[{idx}/{len(rows)}] Cached update: '{cleaned_venue}'")
            continue

        # Bias query to Greater Los Angeles area
        query_candidates = [
            f"{cleaned_venue}, Los Angeles, CA",
            f"{cleaned_venue}, California",
            cleaned_venue
        ]

        found_coords = None
        for candidate in query_candidates:
            try:
                loc = geocode(candidate)
                if loc:
                    found_coords = (loc.latitude, loc.longitude)
                    break
            except Exception as e:
                print(f"API notice on '{candidate}': {e}")
                continue

        cleaned_cache[cleaned_venue] = found_coords

        if found_coords:
            lat, lon = found_coords
            cur.execute("""
                UPDATE events
                SET geom = ST_SetSRID(ST_MakePoint(%s, %s), 4326)::geography
                WHERE location_name = %s;
            """, (lon, lat, raw_venue))
            conn.commit()
            print(f"[{idx}/{len(rows)}] SUCCESS: '{raw_venue}' -> '{cleaned_venue}' -> ({lat}, {lon})")
        else:
            print(f"[{idx}/{len(rows)}] NOT FOUND: '{cleaned_venue}' (raw: '{raw_venue}')")

    cur.close()
    conn.close()
    print("\nGeocoding run complete.")

if __name__ == "__main__":
    geocode_venues()