# Scraping/movieInfo.py
import os
import re
import time
import requests
import psycopg2
from psycopg2.extras import RealDictCursor
from dotenv import load_dotenv

load_dotenv()

TMDB_API_KEY = os.getenv("TMDB_API_KEY")
if not TMDB_API_KEY:
    raise RuntimeError("TMDB_API_KEY is missing! Check your root .env file.")

TMDB_SEARCH_URL = "https://api.themoviedb.org/3/search/movie"
TMDB_DETAILS_URL = "https://api.themoviedb.org/3/movie"
TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p/w500"

# O(1) lookup dictionary from TMDB's official movie genre list
GENRE_MAP = {
    28: "Action",
    12: "Adventure",
    16: "Animation",
    35: "Comedy",
    80: "Crime",
    99: "Documentary",
    18: "Drama",
    10751: "Family",
    14: "Fantasy",
    36: "History",
    27: "Horror",
    10402: "Music",
    9648: "Mystery",
    10749: "Romance",
    878: "Science Fiction",
    10770: "TV Movie",
    53: "Thriller",
    10752: "War",
    37: "Western",
}


def get_db_connection():
    return psycopg2.connect(
        host=os.getenv("DB_HOST"),
        database=os.getenv("DB_NAME"),
        user=os.getenv("DB_USER"),
        password=os.getenv("DB_PASSWORD"),
        port=os.getenv("DB_PORT", "5432"),
        cursor_factory=RealDictCursor,
    )


def clean_movie_title(raw_title: str) -> str:
    """Strips LA repertory cinema suffixes (e.g. '(35mm)', '- Q&A', 'Screening') for cleaner TMDB matching."""
    cleaned = re.sub(r"\s*\([^)]*\)", "", raw_title)
    cleaned = re.sub(
        r"\s*[-:|]\s*(35mm|70mm|4k|q&a|screening|double feature).*$",
        "",
        cleaned,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(r"\s+screening$", "", cleaned, flags=re.IGNORECASE)
    return cleaned.strip()


def fetch_tmdb_movie(raw_title: str) -> dict | None:
    """Searches TMDB using a cleaned title, grabs results[0], translates genres, and fetches runtime."""
    search_query = clean_movie_title(raw_title)
    if not search_query:
        return None

    # Supports both v3 API keys (32-char) and v4 Bearer tokens (JWT starting with eyJ)
    headers = {}
    params = {
        "query": search_query,
        "include_adult": "false",
        "language": "en-US",
    }
    if TMDB_API_KEY.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {TMDB_API_KEY}"
    else:
        params["api_key"] = TMDB_API_KEY

    res = requests.get(TMDB_SEARCH_URL, headers=headers, params=params, timeout=10)
    res.raise_for_status()
    results = res.json().get("results", [])

    if not results:
        return None

    top_match = results[0]
    tmdb_id = top_match["id"]

    # Translate genre IDs -> genre names
    genre_names = [
        GENRE_MAP[gid]
        for gid in top_match.get("genre_ids", [])
        if gid in GENRE_MAP
    ]

    poster_path = top_match.get("poster_path")
    poster_url = f"{TMDB_IMAGE_BASE}{poster_path}" if poster_path else None

    # Fetch runtime from /movie/{id} to compute end_time
    runtime = None
    details_params = {} if TMDB_API_KEY.startswith("eyJ") else {"api_key": TMDB_API_KEY}
    details_res = requests.get(
        f"{TMDB_DETAILS_URL}/{tmdb_id}",
        headers=headers,
        params=details_params,
        timeout=10,
    )
    if details_res.ok:
        runtime = details_res.json().get("runtime")

    return {
        "overview": top_match.get("overview") or None,
        "poster_url": poster_url,
        "genres": genre_names,
        "runtime": runtime if runtime and runtime > 0 else None,
    }


def enrich_all_films():
    conn = get_db_connection()
    try:
        with conn:
            with conn.cursor() as cur:
                # 1. Select only unenriched rows in the 'film' category
                cur.execute("""
                    SELECT DISTINCT TRIM(title) AS clean_title
                    FROM events
                    WHERE LOWER(TRIM(category)) = 'film'
                      AND (poster_url IS NULL OR description IS NULL)
                """)
                titles = [row["clean_title"] for row in cur.fetchall()]
                print(f"Found {len(titles)} unique movies to enrich from TMDB.")

                for idx, title in enumerate(titles, start=1):
                    movie_data = fetch_tmdb_movie(title)
                    if not movie_data:
                        print(f"[{idx}/{len(titles)}] No TMDB match for: {title}")
                        continue

                    # 2. Update all matching 'film' rows guard TIMESTAMPTZ cast with ISO regex
                    cur.execute(
                        r"""
                        UPDATE events
                        SET
                            description = COALESCE(%s, description),
                            poster_url  = %s,
                            genres      = %s,
                            end_time    = CASE
                                WHEN %s IS NOT NULL
                                     AND start_time IS NOT NULL
                                     AND start_time ~ '^\d{4}-\d{2}-\d{2}'
                                THEN start_time::TIMESTAMPTZ + ((%s + 15) * INTERVAL '1 minute')
                                ELSE end_time
                            END
                        WHERE LOWER(TRIM(category)) = 'film'
                          AND LOWER(TRIM(title)) = LOWER(%s)
                        """,
                        (
                            movie_data["overview"],
                            movie_data["poster_url"],
                            movie_data["genres"],
                            movie_data["runtime"],
                            movie_data["runtime"],
                            title,
                        ),
                    )

                    print(
                        f"[{idx}/{len(titles)}] Enriched '{title}' -> {movie_data['genres']} ({cur.rowcount} rows)"
                    )
                    time.sleep(0.1)
    finally:
        conn.close()


if __name__ == "__main__":
    enrich_all_films()