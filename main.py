import csv
import hashlib
import json
import logging
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import closing
from datetime import date, datetime, timedelta
from functools import lru_cache
from io import TextIOWrapper
from itertools import chain
from pathlib import Path
from typing import Literal, Optional
from zipfile import BadZipFile, ZipFile
from zoneinfo import ZoneInfo
from fastapi.staticfiles import StaticFiles
import psycopg2
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from psycopg2.extras import RealDictCursor
from pwdlib import PasswordHash
from pydantic import BaseModel, EmailStr, SecretStr

load_dotenv()

password_hasher = PasswordHash.recommended()
DUMMY_PASSWORD_HASH = password_hasher.hash(secrets.token_urlsafe(32))

SESSION_COOKIE_NAME = "webbed_session"
SESSION_LIFETIME = timedelta(days=7)
SESSION_COOKIE_SECURE = os.getenv("SESSION_COOKIE_SECURE", "true").lower() == "true"

app = FastAPI(title="Event Recommendation API", version="1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

METERS_PER_MILE = 1609.344
ZIP_CENTROIDS_FILE = Path(__file__).resolve().parent / Path(
    os.getenv("ZIP_CENTROIDS_FILE", "").strip() or "zip_centroids.zip"
).expanduser()
logger = logging.getLogger("uvicorn.error")

EVENT_COLUMNS = """
    e.id AS id,
    e.id AS event_id,
    o.id AS occurrence_id,
    e.title,
    e.description,
    e.categories,
    e.categories[1] AS category,
    e.poster_url AS image_url,
    o.local_date,
    o.start_time,
    o.end_time,
    e.runtime_minutes,
    e.external_source,
    e.external_id,
    CASE
        WHEN o.end_time IS NULL
          AND o.start_time IS NOT NULL
          AND NOT o.is_wide_release
          AND e.external_source = 'tmdb'
          AND NULLIF(e.external_id, '') IS NOT NULL
          AND e.runtime_minutes > 0
        THEN o.start_time + make_interval(mins => e.runtime_minutes)
    END AS estimated_end_time,
    o.schedule_note,
    o.schedule_note AS showtime_raw,
    COALESCE(o.ticket_url, o.source_url) AS source_url,
    o.ticket_url,
    o.alternate_ticket_urls,
    o.price,
    o.is_wide_release,
    v.id AS venue_id,
    COALESCE(v.name, o.venue_name) AS venue_name,
    COALESCE(v.name, o.venue_name) AS location_name,
    v.street_address,
    v.city,
    v.state,
    v.zip_code
"""

EVENT_JOINS = """
    FROM occurrences o
    JOIN events e ON e.id = o.event_id
    LEFT JOIN venues v ON v.id = o.venue_id
"""

TODAY_IN_LA = "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date"
CATEGORY_FILTER = """
    EXISTS (
        SELECT 1
        FROM unnest(e.categories) AS tag(name)
        WHERE lower(tag.name) = lower(%s)
    )
"""


def get_db_connection():
    return psycopg2.connect(
        host=os.getenv("DB_HOST"),
        database=os.getenv("DB_NAME"),
        user=os.getenv("DB_USER"),
        password=os.getenv("DB_PASSWORD"),
        port=os.getenv("DB_PORT", "5432"),
        cursor_factory=RealDictCursor,
    )


def fetch_rows(sql, params):
    with closing(get_db_connection()) as conn:
        with conn.cursor() as cursor:
            cursor.execute(sql, params)
            return cursor.fetchall()


def read_zip_centroids(stream):
    header = stream.readline()
    delimiter = "|" if "|" in header else "\t"
    reader = csv.DictReader(chain([header], stream), delimiter=delimiter)
    reader.fieldnames = [name.strip().upper() for name in (reader.fieldnames or [])]
    if not {"GEOID", "INTPTLAT", "INTPTLONG"}.issubset(reader.fieldnames):
        raise ValueError("Expected a Census ZIP Code Tabulation Areas file")

    points = {}
    for row in reader:
        code = (row.get("GEOID") or "").strip()
        if len(code) != 5 or not code.isascii() or not code.isdigit():
            raise ValueError("ZIP dataset contains an invalid GEOID")
        try:
            lat = float(row["INTPTLAT"])
            lon = float(row["INTPTLONG"])
        except (TypeError, ValueError) as error:
            raise ValueError("ZIP dataset contains invalid coordinates") from error
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            raise ValueError("ZIP dataset contains coordinates outside valid ranges")
        points[code] = (lat, lon)
    if not points:
        raise ValueError("ZIP dataset is empty")
    return points


@lru_cache(maxsize=1)
def load_zip_centroids(path):
    if path.suffix.lower() == ".zip":
        with ZipFile(path) as archive:
            text_files = [name for name in archive.namelist() if name.lower().endswith(".txt")]
            if len(text_files) != 1:
                raise ValueError("Expected one Census text file in the ZIP archive")
            with TextIOWrapper(archive.open(text_files[0]), encoding="utf-8-sig", newline="") as stream:
                return read_zip_centroids(stream)
    with path.open(encoding="utf-8-sig", newline="") as stream:
        return read_zip_centroids(stream)


def resolve_zip(zip_code):
    try:
        point = load_zip_centroids(ZIP_CENTROIDS_FILE).get(zip_code)
    except (OSError, ValueError, BadZipFile, csv.Error) as error:
        logger.warning("Could not load ZIP coordinates from %s: %s", ZIP_CENTROIDS_FILE, error)
        raise HTTPException(
            status_code=503,
            detail="ZIP lookup is unavailable. Check the Census data file on the API server.",
        ) from error
    if point is None:
        raise HTTPException(status_code=404, detail=f"No search coordinates found for ZIP {zip_code}.")
    return point


def clean_tag_filters(raw_tags: Optional[list[str]]) -> list[str]:
    cleaned = []
    seen = set()
    for tag in raw_tags or []:
        value = tag.strip()
        if value and value.lower() not in seen:
            seen.add(value.lower())
            cleaned.append(value)
    return cleaned


VISIBLE_UNTIL_SQL = """
    COALESCE(
        start_time,
        (local_date + 1)::timestamp AT TIME ZONE 'America/Los_Angeles'
    )
"""


def paginate_event_results(results, offset):
    total_events = int(results[0]["total_events"]) if results else 0
    for row in results:
        row.pop("total_events", None)
    event_count = len({row["event_id"] for row in results})
    has_more = (offset + event_count) < total_events
    return event_count, total_events, has_more


@app.get("/event-tags")
def list_event_tags():
    rows = fetch_rows(
        """
        SELECT tag
        FROM (
            SELECT DISTINCT ON (lower(btrim(tag_name)))
                btrim(tag_name) AS tag
            FROM public.events AS e
            JOIN public.occurrences AS o ON o.event_id = e.id
            CROSS JOIN LATERAL unnest(e.categories) AS tag_name
            WHERE NULLIF(btrim(tag_name), '') IS NOT NULL
              AND COALESCE(
                  o.start_time,
                  (o.local_date + 1)::timestamp AT TIME ZONE 'America/Los_Angeles'
              ) > CURRENT_TIMESTAMP
            ORDER BY lower(btrim(tag_name)), btrim(tag_name) ASC
        ) AS distinct_tags
        ORDER BY lower(tag) ASC, tag ASC
        """,
        (),
    )
    return {"tags": [row["tag"] for row in rows]}


@app.get("/events")
def get_events(
    limit: int = Query(60, ge=1, le=100),
    offset: int = Query(0, ge=0),
    category: Optional[str] = Query(None),
    tag: Optional[list[str]] = Query(None, description="Filter by one or more tags (must match all)"),
    start_date: Optional[date] = Query(None, description="First local date to include"),
    end_date: Optional[date] = Query(None, description="Last local date to include"),
):
    if start_date and end_date and end_date < start_date:
        raise HTTPException(status_code=422, detail="end_date must be on or after start_date")

    conditions = ["TRUE"]
    params = []

    if start_date:
        conditions.append("o.local_date >= %s")
        params.append(start_date)

    if end_date:
        conditions.append("o.local_date <= %s")
        params.append(end_date)

    if category and category.strip():
        conditions.append(CATEGORY_FILTER)
        params.append(category.strip())

    for selected_tag in clean_tag_filters(tag):
        conditions.append(CATEGORY_FILTER)
        params.append(selected_tag)

    results = fetch_rows(
        f"""
        WITH candidate_rows AS (
            SELECT {EVENT_COLUMNS}
            {EVENT_JOINS}
            WHERE {' AND '.join(conditions)}
        ),
        matching_rows AS (
            SELECT
                *,
                {VISIBLE_UNTIL_SQL} AS visible_until
            FROM candidate_rows
            WHERE {VISIBLE_UNTIL_SQL} > CURRENT_TIMESTAMP
        ),
        event_groups AS (
            SELECT
                event_id,
                MIN(local_date) AS first_date,
                MIN(start_time) AS first_time,
                COUNT(*) OVER() AS total_events
            FROM matching_rows
            GROUP BY event_id
        ),
        paged_events AS (
            SELECT event_id, first_date, first_time, total_events
            FROM event_groups
            ORDER BY first_date ASC, first_time ASC NULLS LAST, event_id ASC
            LIMIT %s OFFSET %s
        )
        SELECT
            m.*,
            p.total_events
        FROM matching_rows m
        JOIN paged_events p ON p.event_id = m.event_id
        ORDER BY p.first_date ASC, p.first_time ASC NULLS LAST, m.event_id ASC,
                 m.local_date ASC, m.start_time ASC NULLS LAST, m.occurrence_id ASC
        """,
        (*params, limit, offset),
    )

    event_count, total_events, has_more = paginate_event_results(results, offset)
    return {
        "count": len(results),
        "event_count": event_count,
        "total_events": total_events,
        "limit": limit,
        "offset": offset,
        "has_more": has_more,
        "events": results,
    }


@app.get("/events/nearby")
def get_nearby_events(
    lat: Optional[float] = Query(None, ge=-90, le=90, description="Latitude"),
    lon: Optional[float] = Query(None, ge=-180, le=180, description="Longitude"),
    zip_code: Optional[str] = Query(None, alias="zip", pattern=r"^[0-9]{5}$", description="Five-digit US ZIP"),
    radius_miles: float = Query(10.0, ge=0.5, le=100.0),
    q: Optional[str] = Query(None, description="Keyword in title or description"),
    category: Optional[str] = Query(None, description="Exact category, case-insensitive"),
    tag: Optional[list[str]] = Query(None, description="Filter by one or more tags (must match all)"),
    venue: Optional[str] = Query(None, description="Venue name search"),
    start_date: Optional[date] = Query(None, description="First local date to include"),
    end_date: Optional[date] = Query(None, description="Last local date to include"),
    limit: int = Query(60, ge=1, le=100),
    offset: int = Query(0, ge=0),
):
    if start_date and end_date and end_date < start_date:
        raise HTTPException(status_code=422, detail="end_date must be on or after start_date")

    if zip_code is not None:
        if lat is not None or lon is not None:
            raise HTTPException(status_code=422, detail="Use zip or lat and lon.")
        lat, lon = resolve_zip(zip_code)
    elif lat is None or lon is None:
        raise HTTPException(status_code=422, detail="Provide zip or both lat and lon.")

    conditions = ["v.location IS NOT NULL", "ST_DWithin(v.location, origin.point, %s)"]
    params = [lon, lat, radius_miles * METERS_PER_MILE]

    if start_date:
        conditions.append("o.local_date >= %s")
        params.append(start_date)

    if end_date:
        conditions.append("o.local_date <= %s")
        params.append(end_date)

    if q and q.strip():
        conditions.append("(e.title ILIKE %s OR e.description ILIKE %s)")
        term = f"%{q.strip()}%"
        params.extend([term, term])

    if category and category.strip():
        conditions.append(CATEGORY_FILTER)
        params.append(category.strip())

    for selected_tag in clean_tag_filters(tag):
        conditions.append(CATEGORY_FILTER)
        params.append(selected_tag)

    if venue and venue.strip():
        conditions.append("COALESCE(v.name, o.venue_name) ILIKE %s")
        params.append(f"%{venue.strip()}%")

    results = fetch_rows(
        f"""
        WITH origin AS (
            SELECT ST_SetSRID(ST_MakePoint(%s, %s), 4326)::geography AS point
        ),
        candidate_rows AS (
            SELECT {EVENT_COLUMNS},
                ROUND((ST_Distance(v.location, origin.point) / {METERS_PER_MILE})::numeric, 2)
                    AS distance_miles
            {EVENT_JOINS}
            CROSS JOIN origin
            WHERE {' AND '.join(conditions)}
        ),
        matching_rows AS (
            SELECT
                *,
                {VISIBLE_UNTIL_SQL} AS visible_until
            FROM candidate_rows
            WHERE {VISIBLE_UNTIL_SQL} > CURRENT_TIMESTAMP
        ),
        event_groups AS (
            SELECT
                event_id,
                MIN(distance_miles) AS nearest_miles,
                MIN(local_date) AS first_date,
                MIN(start_time) AS first_time,
                COUNT(*) OVER() AS total_events
            FROM matching_rows
            GROUP BY event_id
        ),
        paged_events AS (
            SELECT event_id, nearest_miles, first_date, first_time, total_events
            FROM event_groups
            ORDER BY nearest_miles ASC, first_date ASC, first_time ASC NULLS LAST, event_id ASC
            LIMIT %s OFFSET %s
        )
        SELECT
            m.*,
            p.total_events
        FROM matching_rows m
        JOIN paged_events p ON p.event_id = m.event_id
        ORDER BY p.nearest_miles ASC, p.first_date ASC, p.first_time ASC NULLS LAST, m.event_id ASC,
                 m.distance_miles ASC, m.local_date ASC, m.start_time ASC NULLS LAST, m.occurrence_id ASC
        """,
        (*params, limit, offset),
    )

    event_count, total_events, has_more = paginate_event_results(results, offset)
    return {
        "count": len(results),
        "event_count": event_count,
        "total_events": total_events,
        "limit": limit,
        "offset": offset,
        "has_more": has_more,
        "filters_applied": {
            "zip": zip_code,
            "radius_miles": radius_miles,
            "q": q,
            "category": category,
            "tags": clean_tag_filters(tag),
            "venue": venue,
            "start_date": start_date.isoformat() if start_date else None,
            "end_date": end_date.isoformat() if end_date else None,
        },
        "events": results,
    }


@app.get("/events/{event_id}")
def get_event_by_id(event_id: int):
    rows = fetch_rows(
        f"""
        WITH candidate_rows AS (
            SELECT {EVENT_COLUMNS}
            {EVENT_JOINS}
            WHERE e.id = %s
        )
        SELECT
            *,
            {VISIBLE_UNTIL_SQL} AS visible_until
        FROM candidate_rows
        WHERE {VISIBLE_UNTIL_SQL} > CURRENT_TIMESTAMP
        ORDER BY local_date ASC, start_time ASC NULLS LAST, occurrence_id ASC
        """,
        (event_id,),
    )
    if not rows:
        rows = fetch_rows(
            f"""
            WITH candidate_rows AS (
                SELECT {EVENT_COLUMNS}
                {EVENT_JOINS}
                WHERE e.id = %s
            )
            SELECT
                *,
                {VISIBLE_UNTIL_SQL} AS visible_until
            FROM candidate_rows
            ORDER BY local_date ASC, start_time ASC NULLS LAST, occurrence_id ASC
            """,
            (event_id,),
        )
    if not rows:
        raise HTTPException(status_code=404, detail=f"Event {event_id} not found.")
    return {"events": rows}

class RegisterRequest(BaseModel):
    username: str
    email: EmailStr
    password: SecretStr

class LoginRequest(BaseModel):
    email: EmailStr
    password: SecretStr


class RegisterResponse(BaseModel):
    id: int
    username: str

@app.post("/auth/register", response_model=RegisterResponse, status_code=201)
def register_user(body: RegisterRequest, response: Response):
    username = body.username.strip()
    email = str(body.email).strip()
    password = body.password.get_secret_value()

    if not 3 <= len(username) <= 32:
        raise HTTPException(
            status_code=422,
            detail="Username must be between 3 and 32 characters.",
        )

    if not 15 <= len(password) <= 128:
        raise HTTPException(
            status_code=422,
            detail="Password must be between 15 and 128 characters.",
        )

    password_hash = password_hasher.hash(password)

    session_token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(session_token.encode("utf-8")).hexdigest()

    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.users (username, email, password_hash)
                    VALUES (%s, %s, %s)
                    ON CONFLICT DO NOTHING
                    RETURNING id, username
                    """,
                    (username, email, password_hash),
                )
                user = cur.fetchone()

                if user is None:
                    raise HTTPException(
                        status_code=409,
                        detail="That username or email is already in use.",
                    )

                cur.execute(
                    """
                    INSERT INTO public.user_sessions
                        (token_hash, user_id, expires_at)
                    VALUES (%s, %s, now() + %s)
                    """,
                    (token_hash, user["id"], SESSION_LIFETIME),
                )

    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=session_token,
        max_age=int(SESSION_LIFETIME.total_seconds()),
        httponly=True,
        secure=SESSION_COOKIE_SECURE,
        samesite="lax",
        path="/",
    )

    return user

def _lookup_session_user(request: Request):
    session_token = request.cookies.get(SESSION_COOKIE_NAME)
    if not session_token:
        return None

    token_hash = hashlib.sha256(session_token.encode("utf-8")).hexdigest()
    users = fetch_rows(
        """
        SELECT u.id, u.username
        FROM public.user_sessions AS s
        JOIN public.users AS u ON u.id = s.user_id
        WHERE s.token_hash = %s
          AND s.expires_at > now()
        """,
        (token_hash,),
    )
    return users[0] if users else None


def get_optional_current_user(request: Request):
    return _lookup_session_user(request)


@app.get("/auth/me", response_model=RegisterResponse)
def get_current_user(request: Request, response: Response):
    session_token = request.cookies.get(SESSION_COOKIE_NAME)

    if not session_token:
        raise HTTPException(
            status_code=401,
            detail="You are not signed in.",
            headers={"Cache-Control": "no-store"},
        )

    user = _lookup_session_user(request)

    if not user:
        raise HTTPException(
            status_code=401,
            detail="Your session is invalid or has expired.",
            headers={"Cache-Control": "no-store"},
        )

    response.headers["Cache-Control"] = "no-store"
    return user

@app.put("/me/saved/{event_id}")
def save_event(
    event_id: int,
    current_user: dict = Depends(get_current_user),
    x_webbed_request: str = Header(default=""),
):
    if x_webbed_request != "1":
        raise HTTPException(status_code=403, detail="Invalid save request.")

    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT id FROM public.events WHERE id = %s FOR KEY SHARE",
                    (event_id,),
                )
                if cur.fetchone() is None:
                    raise HTTPException(status_code=404, detail="Event not found.")

                cur.execute(
                    """
                    INSERT INTO public.user_saved_events (user_id, event_id)
                    VALUES (%s, %s)
                    ON CONFLICT (user_id, event_id) DO NOTHING
                    """,
                    (current_user["id"], event_id),
                )

    return {"event_id": event_id, "saved": True}

@app.post("/auth/logout", status_code=204)
def logout_user(request: Request):
    if request.headers.get("X-Webbed-Request") != "1":
        raise HTTPException(status_code=403, detail="Invalid logout request.")

    session_token = request.cookies.get(SESSION_COOKIE_NAME)

    if session_token:
        token_hash = hashlib.sha256(session_token.encode("utf-8")).hexdigest()

        with closing(get_db_connection()) as conn:
            with conn:
                with conn.cursor() as cur:
                    cur.execute(
                        "DELETE FROM public.user_sessions WHERE token_hash = %s",
                        (token_hash,),
                    )

    response = Response(status_code=204)
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        secure=SESSION_COOKIE_SECURE,
        httponly=True,
        samesite="lax",
    )
    response.headers["Cache-Control"] = "no-store"
    return response

@app.post("/auth/login", response_model=RegisterResponse)
def login_user(
    body: LoginRequest,
    response: Response,
    x_webbed_request: str = Header(default=""),
):
    if x_webbed_request != "1":
        raise HTTPException(status_code=403, detail="Invalid login request.")

    rows = fetch_rows(
        """
        SELECT id, username, password_hash
        FROM public.users
        WHERE lower(btrim(email)) = lower(%s)
        """,
        (str(body.email).strip(),),
    )

    user = rows[0] if rows else None
    stored_hash = user["password_hash"] if user else DUMMY_PASSWORD_HASH
    password_matches = password_hasher.verify(
        body.password.get_secret_value(),
        stored_hash,
    )

    if user is None or not password_matches:
        raise HTTPException(
            status_code=401,
            detail="Incorrect email or password.",
        )

    session_token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(session_token.encode("utf-8")).hexdigest()

    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.user_sessions
                        (token_hash, user_id, expires_at)
                    VALUES (%s, %s, now() + %s)
                    """,
                    (token_hash, user["id"], SESSION_LIFETIME),
                )

    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=session_token,
        max_age=int(SESSION_LIFETIME.total_seconds()),
        httponly=True,
        secure=SESSION_COOKIE_SECURE,
        samesite="lax",
        path="/",
    )
    response.headers["Cache-Control"] = "no-store"
    return {"id": user["id"], "username": user["username"]}

@app.put("/me/saved/{event_id}")
def save_event(
    event_id: int,
    current_user: dict = Depends(get_current_user),
    x_webbed_request: str = Header(default=""),
):
    if x_webbed_request != "1":
        raise HTTPException(status_code=403, detail="Invalid save request.")

    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT id FROM public.events WHERE id = %s FOR KEY SHARE",
                    (event_id,),
                )
                if cur.fetchone() is None:
                    raise HTTPException(status_code=404, detail="Event not found.")

                cur.execute(
                    """
                    INSERT INTO public.user_saved_events (user_id, event_id)
                    VALUES (%s, %s)
                    ON CONFLICT (user_id, event_id) DO NOTHING
                    """,
                    (current_user["id"], event_id),
                )

    return {"event_id": event_id, "saved": True}

@app.get("/me/saved")
def get_saved_events(current_user: dict = Depends(get_current_user)):
    rows = fetch_rows(
        f"""
        SELECT s.saved_at, {EVENT_COLUMNS}
        FROM public.user_saved_events AS s
        JOIN public.events AS e
          ON e.id = s.event_id
        LEFT JOIN public.occurrences AS o
          ON o.event_id = e.id
         AND o.local_date >= {TODAY_IN_LA}
        LEFT JOIN public.venues AS v
          ON v.id = o.venue_id
        WHERE s.user_id = %s
        ORDER BY s.saved_at DESC, e.id ASC,
                 o.local_date ASC, o.start_time ASC NULLS LAST, o.id ASC
        """,
        (current_user["id"],),
    )

    saved_by_id = {}

    for row in rows:
        event_id = row["event_id"]

        if event_id not in saved_by_id:
            saved_by_id[event_id] = {
                "event_id": event_id,
                "event_title": row["title"],
                "saved_at": row["saved_at"],
                "event": {
                    "id": event_id,
                    "title": row["title"],
                    "description": row["description"],
                    "categories": row["categories"],
                    "category": row["category"],
                    "image_url": row["image_url"],
                    "runtime_minutes": row["runtime_minutes"],
                },
                "screenings": [],
            }

        if row["occurrence_id"] is not None:
            saved_by_id[event_id]["screenings"].append(row)

    return {"saved": list(saved_by_id.values())}

@app.delete("/me/saved/{event_id}", status_code=204)
def remove_saved_event(
    event_id: int,
    current_user: dict = Depends(get_current_user),
    x_webbed_request: str = Header(default=""),
):
    if x_webbed_request != "1":
        raise HTTPException(status_code=403, detail="Invalid remove request.")

    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    DELETE FROM public.user_saved_events
                    WHERE user_id = %s AND event_id = %s
                    """,
                    (current_user["id"], event_id),
                )

    return Response(status_code=204)


_shares_table_ready = False


def ensure_user_shares_table(cur):
    global _shares_table_ready
    if _shares_table_ready:
        return

    cur.execute("SELECT to_regclass('public.user_shares') IS NOT NULL AS exists")
    row = cur.fetchone()
    if row and row["exists"]:
        _shares_table_ready = True
        return

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS public.user_shares (
            id BIGSERIAL PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
            event_id BIGINT NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
            occurrence_id BIGINT NULL REFERENCES public.occurrences(id) ON DELETE SET NULL,
            action TEXT NOT NULL CHECK (action IN ('suggested', 'copied')),
            shared_url TEXT NULL,
            shared_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS user_shares_user_shared_at_idx
            ON public.user_shares (user_id, shared_at DESC, id DESC);
        """
    )
    _shares_table_ready = True


class ShareCreateRequest(BaseModel):
    event_id: int
    occurrence_id: Optional[int] = None
    action: Literal["suggested", "copied"] = "copied"
    shared_url: Optional[str] = None


@app.post("/me/shares", status_code=201)
def record_share(
    body: ShareCreateRequest,
    current_user: dict = Depends(get_current_user),
    x_webbed_request: str = Header(default=""),
):
    if x_webbed_request != "1":
        raise HTTPException(status_code=403, detail="Invalid share request.")

    shared_url = body.shared_url.strip() if isinstance(body.shared_url, str) else None
    if shared_url == "":
        shared_url = None
    if shared_url is not None and len(shared_url) > 2048:
        raise HTTPException(status_code=422, detail="Shared URL is too long.")

    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                ensure_user_shares_table(cur)

                cur.execute(
                    "SELECT id FROM public.events WHERE id = %s FOR KEY SHARE",
                    (body.event_id,),
                )
                if cur.fetchone() is None:
                    raise HTTPException(status_code=404, detail="Event not found.")

                if body.occurrence_id is not None:
                    cur.execute(
                        """
                        SELECT event_id
                        FROM public.occurrences
                        WHERE id = %s
                        FOR KEY SHARE
                        """,
                        (body.occurrence_id,),
                    )
                    occ = cur.fetchone()
                    if occ is None:
                        raise HTTPException(status_code=404, detail="Selected showtime not found.")
                    if occ["event_id"] != body.event_id:
                        raise HTTPException(
                            status_code=400,
                            detail="Selected showtime does not belong to this event.",
                        )

                cur.execute(
                    """
                    INSERT INTO public.user_shares
                        (user_id, event_id, occurrence_id, action, shared_url)
                    VALUES (%s, %s, %s, %s, %s)
                    RETURNING id, event_id, occurrence_id, action, shared_url, shared_at
                    """,
                    (
                        current_user["id"],
                        body.event_id,
                        body.occurrence_id,
                        body.action,
                        shared_url,
                    ),
                )
                created = cur.fetchone()

    return created


@app.get("/me/shares")
def get_shared_events(current_user: dict = Depends(get_current_user)):
    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                ensure_user_shares_table(cur)
                cur.execute(
                    f"""
                    SELECT
                        sh.id AS share_id,
                        sh.action,
                        sh.occurrence_id AS shared_occurrence_id,
                        sh.shared_url,
                        sh.shared_at,
                        e.id AS event_id,
                        e.title,
                        e.description,
                        e.categories,
                        e.categories[1] AS category,
                        e.poster_url AS image_url,
                        e.runtime_minutes,
                        o.id AS occurrence_id,
                        o.local_date,
                        o.start_time,
                        o.end_time,
                        CASE
                            WHEN o.end_time IS NULL
                              AND o.start_time IS NOT NULL
                              AND NOT o.is_wide_release
                              AND e.external_source = 'tmdb'
                              AND NULLIF(e.external_id, '') IS NOT NULL
                              AND e.runtime_minutes > 0
                            THEN o.start_time + make_interval(mins => e.runtime_minutes)
                        END AS estimated_end_time,
                        o.schedule_note,
                        o.schedule_note AS showtime_raw,
                        COALESCE(o.ticket_url, o.source_url) AS source_url,
                        o.ticket_url,
                        o.alternate_ticket_urls,
                        o.price,
                        o.is_wide_release,
                        v.id AS venue_id,
                        COALESCE(v.name, o.venue_name) AS venue_name,
                        COALESCE(v.name, o.venue_name) AS location_name,
                        v.street_address,
                        v.city,
                        v.state,
                        v.zip_code
                    FROM public.user_shares AS sh
                    JOIN public.events AS e
                      ON e.id = sh.event_id
                    LEFT JOIN public.occurrences AS o
                      ON o.id = sh.occurrence_id
                    LEFT JOIN public.venues AS v
                      ON v.id = o.venue_id
                    WHERE sh.user_id = %s
                    ORDER BY sh.shared_at DESC, sh.id DESC
                    """,
                    (current_user["id"],),
                )
                rows = cur.fetchall()

    shares = []
    for row in rows:
        screenings = []
        if row["occurrence_id"] is not None:
            screenings.append(
                {
                    "id": row["event_id"],
                    "event_id": row["event_id"],
                    "occurrence_id": row["occurrence_id"],
                    "title": row["title"],
                    "description": row["description"],
                    "categories": row["categories"],
                    "category": row["category"],
                    "image_url": row["image_url"],
                    "local_date": row["local_date"],
                    "start_time": row["start_time"],
                    "end_time": row["end_time"],
                    "runtime_minutes": row["runtime_minutes"],
                    "estimated_end_time": row["estimated_end_time"],
                    "schedule_note": row["schedule_note"],
                    "showtime_raw": row["showtime_raw"],
                    "source_url": row["source_url"],
                    "ticket_url": row["ticket_url"],
                    "alternate_ticket_urls": row["alternate_ticket_urls"],
                    "price": row["price"],
                    "is_wide_release": row["is_wide_release"],
                    "venue_id": row["venue_id"],
                    "venue_name": row["venue_name"],
                    "location_name": row["location_name"],
                    "street_address": row["street_address"],
                    "city": row["city"],
                    "state": row["state"],
                    "zip_code": row["zip_code"],
                }
            )

        shares.append(
            {
                "id": row["share_id"],
                "share_id": row["share_id"],
                "event_id": row["event_id"],
                "event_title": row["title"],
                "action": row["action"],
                "shared_occurrence_id": row["shared_occurrence_id"],
                "shared_url": row["shared_url"],
                "occurred_at": row["shared_at"],
                "event": {
                    "id": row["event_id"],
                    "title": row["title"],
                    "description": row["description"],
                    "categories": row["categories"],
                    "category": row["category"],
                    "image_url": row["image_url"],
                    "runtime_minutes": row["runtime_minutes"],
                },
                "screenings": screenings,
            }
        )

    return {"shares": shares}


@app.delete("/me/shares/{share_id}", status_code=204)
def remove_shared_event(
    share_id: int,
    current_user: dict = Depends(get_current_user),
    x_webbed_request: str = Header(default=""),
):
    if x_webbed_request != "1":
        raise HTTPException(status_code=403, detail="Invalid remove request.")

    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                ensure_user_shares_table(cur)
                cur.execute(
                    """
                    DELETE FROM public.user_shares
                    WHERE id = %s AND user_id = %s
                    """,
                    (share_id, current_user["id"]),
                )

    return Response(status_code=204)


_lobby_tables_ready = False


def ensure_lobby_tables(cur):
    global _lobby_tables_ready
    if _lobby_tables_ready:
        return

    cur.execute(
        """
        SELECT
            to_regclass('public.lobbies') IS NOT NULL AS lobbies_exists,
            to_regclass('public.lobby_members') IS NOT NULL AS members_exists
        """
    )
    row = cur.fetchone()
    if row and row["lobbies_exists"] and row["members_exists"]:
        _lobby_tables_ready = True
        return

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS public.lobbies (
            id BIGSERIAL PRIMARY KEY,
            occurrence_id BIGINT NOT NULL REFERENCES public.occurrences(id) ON DELETE CASCADE,
            created_by_user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS lobbies_occurrence_created_idx
            ON public.lobbies (occurrence_id, created_at DESC, id DESC);

        CREATE TABLE IF NOT EXISTS public.lobby_members (
            lobby_id BIGINT NOT NULL REFERENCES public.lobbies(id) ON DELETE CASCADE,
            user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
            joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY (lobby_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS lobby_members_user_idx
            ON public.lobby_members (user_id);
        """
    )
    _lobby_tables_ready = True


class LobbyCreateRequest(BaseModel):
    name: str


@app.get("/occurrences/{occurrence_id}/lobbies")
def list_occurrence_lobbies(
    occurrence_id: int,
    response: Response,
    current_user: Optional[dict] = Depends(get_optional_current_user),
):
    viewer_id = current_user["id"] if current_user else None

    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                ensure_lobby_tables(cur)
                cur.execute(
                    "SELECT id FROM public.occurrences WHERE id = %s",
                    (occurrence_id,),
                )
                if cur.fetchone() is None:
                    raise HTTPException(status_code=404, detail="Showtime not found.")

                cur.execute(
                    """
                    SELECT
                        l.id,
                        l.occurrence_id,
                        l.name,
                        l.created_at,
                        COUNT(lm.user_id)::int AS member_count,
                        COALESCE(BOOL_OR(lm.user_id = %s), FALSE) AS joined
                    FROM public.lobbies AS l
                    JOIN public.lobby_members AS lm
                      ON lm.lobby_id = l.id
                    WHERE l.occurrence_id = %s
                      AND EXISTS (
                          SELECT 1
                          FROM public.lobby_members AS m
                          WHERE m.lobby_id = l.id
                      )
                    GROUP BY l.id, l.occurrence_id, l.name, l.created_at
                    ORDER BY l.created_at DESC, l.id DESC
                    """,
                    (viewer_id, occurrence_id),
                )
                lobbies = cur.fetchall()

    response.headers["Cache-Control"] = "no-store"
    return {"occurrence_id": occurrence_id, "lobbies": lobbies}


@app.post("/occurrences/{occurrence_id}/lobbies", status_code=201)
def create_occurrence_lobby(
    occurrence_id: int,
    body: LobbyCreateRequest,
    current_user: dict = Depends(get_current_user),
    x_webbed_request: str = Header(default=""),
):
    if x_webbed_request != "1":
        raise HTTPException(status_code=403, detail="Invalid create lobby request.")

    lobby_name = body.name.strip()
    if not lobby_name:
        raise HTTPException(status_code=422, detail="Enter a lobby name.")
    if len(lobby_name) > 80:
        raise HTTPException(status_code=422, detail="Lobby name must be 80 characters or fewer.")

    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                ensure_lobby_tables(cur)
                cur.execute(
                    "SELECT id FROM public.occurrences WHERE id = %s FOR KEY SHARE",
                    (occurrence_id,),
                )
                if cur.fetchone() is None:
                    raise HTTPException(status_code=404, detail="Showtime not found.")

                cur.execute(
                    """
                    INSERT INTO public.lobbies (occurrence_id, created_by_user_id, name)
                    VALUES (%s, %s, %s)
                    RETURNING id, occurrence_id, name, created_at
                    """,
                    (occurrence_id, current_user["id"], lobby_name),
                )
                created = cur.fetchone()

                cur.execute(
                    """
                    INSERT INTO public.lobby_members (lobby_id, user_id)
                    VALUES (%s, %s)
                    ON CONFLICT (lobby_id, user_id) DO NOTHING
                    """,
                    (created["id"], current_user["id"]),
                )

                cur.execute(
                    "SELECT COUNT(*)::int AS member_count FROM public.lobby_members WHERE lobby_id = %s",
                    (created["id"],),
                )
                count_row = cur.fetchone()

    return {
        **created,
        "member_count": count_row["member_count"],
        "joined": True,
    }


def _update_lobby_membership(lobby_id: int, user_id: int, join: bool):
    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                ensure_lobby_tables(cur)
                cur.execute(
                    "SELECT id, occurrence_id FROM public.lobbies WHERE id = %s FOR UPDATE",
                    (lobby_id,),
                )
                lobby = cur.fetchone()

                if join:
                    if lobby is None:
                        raise HTTPException(status_code=404, detail="Lobby not found.")
                    cur.execute(
                        """
                        INSERT INTO public.lobby_members (lobby_id, user_id)
                        VALUES (%s, %s)
                        ON CONFLICT (lobby_id, user_id) DO NOTHING
                        """,
                        (lobby_id, user_id),
                    )
                else:
                    if lobby is not None:
                        cur.execute(
                            """
                            DELETE FROM public.lobby_members
                            WHERE lobby_id = %s AND user_id = %s
                            """,
                            (lobby_id, user_id),
                        )
                        cur.execute(
                            """
                            DELETE FROM public.lobbies AS l
                            WHERE l.id = %s
                              AND NOT EXISTS (
                                  SELECT 1
                                  FROM public.lobby_members AS m
                                  WHERE m.lobby_id = l.id
                              )
                            """,
                            (lobby_id,),
                        )

                cur.execute(
                    "SELECT COUNT(*)::int AS member_count FROM public.lobby_members WHERE lobby_id = %s",
                    (lobby_id,),
                )
                count_row = cur.fetchone()

    return {
        "lobby_id": lobby_id,
        "occurrence_id": lobby["occurrence_id"] if lobby is not None else None,
        "member_count": count_row["member_count"],
        "joined": join,
    }


@app.put("/lobbies/{lobby_id}/membership")
def join_lobby(
    lobby_id: int,
    current_user: dict = Depends(get_current_user),
    x_webbed_request: str = Header(default=""),
):
    if x_webbed_request != "1":
        raise HTTPException(status_code=403, detail="Invalid join lobby request.")
    return _update_lobby_membership(lobby_id, current_user["id"], join=True)


@app.delete("/lobbies/{lobby_id}/membership")
def leave_lobby(
    lobby_id: int,
    current_user: dict = Depends(get_current_user),
    x_webbed_request: str = Header(default=""),
):
    if x_webbed_request != "1":
        raise HTTPException(status_code=403, detail="Invalid leave lobby request.")
    return _update_lobby_membership(lobby_id, current_user["id"], join=False)


@app.get("/me/lobbies")
def get_my_lobbies(response: Response, current_user: dict = Depends(get_current_user)):
    with closing(get_db_connection()) as conn:
        with conn:
            with conn.cursor() as cur:
                ensure_lobby_tables(cur)
                cur.execute(
                    """
                    SELECT
                        l.id AS lobby_id,
                        l.name AS lobby_name,
                        l.created_by_user_id = mine.user_id AS is_creator,
                        mine.joined_at,
                        e.id AS event_id,
                        e.title AS event_title,
                        o.id AS occurrence_id,
                        o.local_date,
                        o.start_time,
                        COALESCE(v.name, o.venue_name) AS venue_name,
                        (
                            SELECT COUNT(*)::int
                            FROM public.lobby_members AS members
                            WHERE members.lobby_id = l.id
                        ) AS member_count
                    FROM public.lobby_members AS mine
                    JOIN public.lobbies AS l ON l.id = mine.lobby_id
                    JOIN public.occurrences AS o ON o.id = l.occurrence_id
                    JOIN public.events AS e ON e.id = o.event_id
                    LEFT JOIN public.venues AS v ON v.id = o.venue_id
                    WHERE mine.user_id = %s
                    ORDER BY mine.joined_at DESC, l.id DESC
                    """,
                    (current_user["id"],),
                )
                rows = cur.fetchall()

    response.headers["Cache-Control"] = "no-store"
    return {"lobbies": rows}


TMDB_API_BASE = "https://api.themoviedb.org/3"
TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p/w780"
TMDB_CACHE_TTL_SECONDS = 6 * 3600
TMDB_GENRE_NAMES = {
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
    878: "Sci-Fi",
    53: "Thriller",
    10752: "War",
    37: "Western",
}

_tmdb_cache = {}
_tmdb_backoff_until = 0.0
_tmdb_lock = threading.Lock()
_tmdb_page_locks = {
    (source, page): threading.Lock()
    for source in ("now_playing", "discover")
    for page in range(1, 21)
}


class TmdbRateLimitError(Exception):
    def __init__(self, retry_after: int):
        super().__init__(f"TMDB rate limit (retry after {retry_after}s)")
        self.retry_after = retry_after


def _fetch_tmdb_page(path: str, params: dict):
    read_token = os.getenv("TMDB_READ_TOKEN", "").strip()
    api_key = os.getenv("TMDB_API_KEY", "").strip()

    if not read_token and not api_key:
        raise HTTPException(
            status_code=503,
            detail="TMDB credentials are not configured on the API server.",
        )

    query = {k: str(v) for k, v in params.items() if v is not None}
    headers = {"Accept": "application/json"}
    if read_token:
        headers["Authorization"] = f"Bearer {read_token}"
    else:
        query["api_key"] = api_key

    url = f"{TMDB_API_BASE}{path}?{urllib.parse.urlencode(query)}"
    req = urllib.request.Request(url, headers=headers)

    try:
        logger.info("TMDB outbound request: path=%s page=%s", path, params.get("page"))
        with urllib.request.urlopen(req, timeout=8) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code == 429:
            raw_retry = exc.headers.get("Retry-After") if exc.headers else None
            try:
                retry_after = max(5, min(300, int(raw_retry))) if raw_retry else 60
            except ValueError:
                retry_after = 60
            raise TmdbRateLimitError(retry_after) from exc
        logger.warning("TMDB returned HTTP %s for %s", exc.code, path)
        raise HTTPException(status_code=502, detail="Could not reach TMDB.") from exc
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        logger.warning("TMDB request failed for %s: %s", path, exc)
        raise HTTPException(status_code=502, detail="Could not reach TMDB.") from exc


def _normalize_tmdb_movie(item: dict):
    tmdb_id = item.get("id")
    if tmdb_id is None:
        return None
    poster_path = item.get("poster_path")
    genre_ids = [gid for gid in (item.get("genre_ids") or []) if isinstance(gid, int)]
    categories = ["Film"]
    for gid in genre_ids:
        name = TMDB_GENRE_NAMES.get(gid)
        if name and name not in categories:
            categories.append(name)

    return {
        "tmdb_id": tmdb_id,
        "title": item.get("title") or item.get("original_title") or "Untitled movie",
        "overview": item.get("overview") or "",
        "description": item.get("overview") or "",
        "poster_path": poster_path,
        "image_url": f"{TMDB_IMAGE_BASE}{poster_path}" if poster_path else None,
        "release_date": item.get("release_date"),
        "vote_average": item.get("vote_average"),
        "vote_count": item.get("vote_count"),
        "genre_ids": genre_ids,
        "categories": categories,
        "category": "Film",
        "external_source": "tmdb",
        "external_id": str(tmdb_id),
        "tmdb_url": f"https://www.themoviedb.org/movie/{tmdb_id}",
    }


def _get_cached_tmdb_page(cache_key: tuple, path: str, params: dict, page: int):
    source = cache_key[0]
    with _tmdb_page_locks[(source, page)]:
        return _load_tmdb_page(cache_key, path, params, page)


def _load_tmdb_page(cache_key: tuple, path: str, params: dict, page: int):
    global _tmdb_backoff_until
    now = time.monotonic()

    with _tmdb_lock:
        cached = _tmdb_cache.get(cache_key)
        if cached and cached[0] > now:
            return cached[1]
        if _tmdb_backoff_until > now:
            if cached:
                return cached[1]
            remaining = max(1, int(_tmdb_backoff_until - now))
            raise HTTPException(
                status_code=503,
                detail="TMDB rate limit active; try again shortly.",
                headers={"Retry-After": str(remaining)},
            )

    try:
        raw = _fetch_tmdb_page(path, params)
    except TmdbRateLimitError as exc:
        with _tmdb_lock:
            _tmdb_backoff_until = time.monotonic() + exc.retry_after
            cached = _tmdb_cache.get(cache_key)
            if cached:
                return cached[1]
        raise HTTPException(
            status_code=503,
            detail="TMDB rate limit active; try again shortly.",
            headers={"Retry-After": str(exc.retry_after)},
        ) from exc

    results = []
    for item in raw.get("results") or []:
        if isinstance(item, dict):
            normalized = _normalize_tmdb_movie(item)
            if normalized is not None:
                results.append(normalized)

    total_pages = int(raw.get("total_pages") or 1)
    resolved_page = int(raw.get("page") or page)
    payload = {
        "page": resolved_page,
        "total_pages": total_pages,
        "has_more": resolved_page < total_pages,
        "results": results,
    }

    with _tmdb_lock:
        _tmdb_cache[cache_key] = (time.monotonic() + TMDB_CACHE_TTL_SECONDS, payload)

    return payload


@app.get("/movies/now-playing")
def get_now_playing_movies(page: int = Query(1, ge=1, le=20)):
    return _get_cached_tmdb_page(
        ("now_playing", page),
        "/movie/now_playing",
        {"region": "US", "language": "en-US", "page": page},
        page,
    )


@app.get("/movies/discover")
def get_discover_movies(
    page: int = Query(1, ge=1, le=20),
    released_before_days: int = Query(28, ge=0, le=365),
):
    today_la = datetime.now(ZoneInfo("America/Los_Angeles")).date()
    cutoff = (
        (today_la - timedelta(days=released_before_days)).isoformat()
        if released_before_days > 0
        else None
    )
    params = {
        "sort_by": "vote_count.desc",
        "include_adult": "false",
        "include_video": "false",
        "language": "en-US",
        "page": page,
    }
    if cutoff:
        params["primary_release_date.lte"] = cutoff

    return _get_cached_tmdb_page(
        ("discover", page, cutoff),
        "/discover/movie",
        params,
        page,
    )

frontend_dist = Path(__file__).resolve().parent / "frontend" / "dist"

if frontend_dist.is_dir():
    app.mount("/", StaticFiles(directory=frontend_dist, html=True), name="frontend")