import argparse
import json
import os
import time
from pathlib import Path
from tempfile import NamedTemporaryFile

from import_event_occurrences import import_key


TMDB_API = "https://api.themoviedb.org/3"
EVENT_UPDATE = """
UPDATE events
SET external_id = %(tmdb_id)s,
    external_source = 'tmdb',
    runtime_minutes = COALESCE(%(runtime_minutes)s::integer, runtime_minutes)
WHERE import_key = %(key)s
  AND (external_source IS NULL OR external_source = 'tmdb')
  AND (external_id IS NULL OR external_id = %(tmdb_id)s)
  AND (
      external_id IS DISTINCT FROM %(tmdb_id)s
      OR external_source IS DISTINCT FROM 'tmdb'
      OR (
          %(runtime_minutes)s::integer IS NOT NULL
          AND runtime_minutes IS DISTINCT FROM %(runtime_minutes)s::integer
      )
  )
"""


def movie_targets(path):
    rows = json.loads(path.read_bytes())
    if not isinstance(rows, list):
        raise ValueError("Expected a JSON array of event occurrences")

    targets = {}
    for index, row in enumerate(rows, start=1):
        event_key = row["event_key"]
        if not event_key.startswith("tmdb:"):
            continue
        films = row.get("films") or []
        tmdb_id = event_key.removeprefix("tmdb:")
        if (not tmdb_id.isascii() or not tmdb_id.isdecimal() or int(tmdb_id) < 1
                or len(films) != 1 or str(films[0].get("tmdb_id")) != tmdb_id):
            raise ValueError(f"Record {index}: TMDB event key and film ID do not match")
        targets[tmdb_id] = import_key("event", event_key)
    return targets


def load_cache(path):
    try:
        cache = json.loads(path.read_bytes())
    except FileNotFoundError:
        return {}
    if not isinstance(cache, dict) or any(
        value is not None and (type(value) is not int or value <= 0)
        for value in cache.values()
    ):
        raise ValueError("The runtime cache must map movie IDs to positive minutes or null")
    return cache


def save_cache(path, cache):
    temporary_path = None
    try:
        with NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, delete=False
        ) as stream:
            temporary_path = Path(stream.name)
            json.dump(cache, stream, indent=2, sort_keys=True)
            stream.write("\n")
        temporary_path.replace(path)
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)


def fetch_runtime(client, tmdb_id):
    for attempt in range(3):
        response = client.get(f"/movie/{tmdb_id}")
        if response.status_code == 404:
            return None
        if response.status_code in {429, 500, 502, 503, 504} and attempt < 2:
            wait = response.headers.get("Retry-After", "")
            delay = int(wait) if wait.isdecimal() else 2 ** attempt
            time.sleep(max(1, delay))
            continue
        if not response.is_success:
            raise ValueError(f"TMDB movie {tmdb_id} returned HTTP {response.status_code}")
        details = response.json()
        if str(details.get("id")) != tmdb_id or "runtime" not in details:
            raise ValueError(f"TMDB returned unexpected movie details for {tmdb_id}")
        runtime = details["runtime"]
        return runtime if type(runtime) is int and runtime > 0 else None


def update_cache(cache_path, cache, missing_ids, token):
    import httpx

    original_size = len(cache)
    try:
        with httpx.Client(
            base_url=TMDB_API,
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            timeout=20,
        ) as client:
            for index, tmdb_id in enumerate(missing_ids, start=1):
                cache[tmdb_id] = fetch_runtime(client, tmdb_id)
                if index % 50 == 0 or index == len(missing_ids):
                    print(f"Fetched {index:,} of {len(missing_ids):,} uncached movies", flush=True)
    except httpx.HTTPError as error:
        raise ValueError(f"TMDB request failed ({type(error).__name__})") from error
    finally:
        if len(cache) != original_size:
            save_cache(cache_path, cache)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="combined_event_occurrences.json")
    parser.add_argument("--cache", type=Path, default=Path("tmdb_runtimes.json"))
    parser.add_argument("--ids-only", action="store_true", help="Set IDs without requesting runtimes")
    parser.add_argument("--dry-run", action="store_true", help="Count matching export events without any connections")
    args = parser.parse_args()

    try:
        targets = movie_targets(args.input)
    except (AttributeError, KeyError, OSError, TypeError, ValueError) as error:
        parser.exit(1, f"Could not read movie events: {error}\n")

    print(f"Found {len(targets):,} distinct single-film events with TMDB IDs.")
    if args.dry_run or not targets:
        return

    database_url = os.environ.get("DATABASE_URL", "").strip()
    if not database_url:
        parser.error("Set DATABASE_URL to the same PostgreSQL connection string used for import.")
    try:
        import psycopg
    except ImportError:
        parser.error('Install the database driver with: py -m pip install "psycopg[binary]"')

    runtimes = {}
    if not args.ids_only:
        if args.cache.resolve() == args.input.resolve():
            parser.error("Choose a cache path separate from the input JSON.")
        try:
            runtimes = load_cache(args.cache)
            missing = sorted(targets.keys() - runtimes.keys(), key=int)
            if missing:
                token = os.environ.get("TMDB_READ_TOKEN", "").strip()
                if not token:
                    parser.error("Set TMDB_READ_TOKEN to your TMDB API Read Access Token, or use --ids-only.")
                update_cache(args.cache, runtimes, missing, token)
        except ImportError:
            parser.error("Install the HTTP client with: py -m pip install httpx")
        except (OSError, ValueError) as error:
            parser.exit(1, f"Runtime lookup failed: {error}\n")
        print(f"Runtimes available for {sum(runtimes.get(movie_id) is not None for movie_id in targets):,} movies.")

    updates = [
        {"key": key, "tmdb_id": tmdb_id, "runtime_minutes": runtimes.get(tmdb_id)}
        for tmdb_id, key in targets.items()
    ]
    try:
        with psycopg.connect(database_url) as connection:
            with connection.cursor() as cursor:
                cursor.executemany(EVENT_UPDATE, updates)
                changed = cursor.rowcount
    except psycopg.Error as error:
        message = error.diag.message_primary or type(error).__name__
        parser.exit(1, f"Movie metadata update failed: {message}\n")

    print(f"Updated {changed:,} existing event rows.")


if __name__ == "__main__":
    main()
