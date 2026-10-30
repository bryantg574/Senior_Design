import argparse
import json
import re
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path


STREET_ABBREVIATIONS = {
    "avenue": "ave", "boulevard": "blvd", "court": "ct", "drive": "dr",
    "east": "e", "lane": "ln", "north": "n", "place": "pl", "road": "rd",
    "south": "s", "street": "st", "west": "w",
}


def normalize(value):
    decomposed = unicodedata.normalize("NFKD", (value or "").casefold())
    plain = "".join(char for char in decomposed if not unicodedata.combining(char))
    return " ".join(re.findall(r"\w+", plain))


def street_key(address):
    # City, state, and ZIP often appear after the first comma.
    tokens = normalize((address or "").split(",", 1)[0]).split()
    if not tokens or not tokens[0].isdigit():
        return None
    return " ".join(STREET_ABBREVIATIONS.get(token, token) for token in tokens)


def zip_code(address):
    match = re.search(r"\b(\d{5})(?:-\d{4})?\s*$", address)
    return match.group(1) if match else None


def same_address(left, right):
    street = street_key(left)
    if street is None or street != street_key(right):
        return False
    left_zip, right_zip = zip_code(left), zip_code(right)
    return not (left_zip and right_zip and left_zip != right_zip)


def choose_venue(address, candidates, approved):
    if not candidates:
        return None, "no_name_match"
    if address:
        matches = [venue for venue in candidates if same_address(address, venue["address"])]
        if len(matches) == 1:
            return matches[0], "matched_address"
        return None, "ambiguous_address" if matches else "address_needs_review"
    if len(candidates) != 1:
        return None, "ambiguous_name"
    if approved:
        return candidates[0], "filled_missing_address"
    return None, "name_match_needs_review"


def match_venues(events, venues, approved_names):
    by_name = defaultdict(list)
    for venue in venues:
        if (venue.get("id") and venue.get("name") and venue.get("address")
                and venue.get("lat") is not None and venue.get("lng") is not None):
            by_name[normalize(venue["name"])].append(venue)

    for name in approved_names:
        if len(by_name.get(name, ())) != 1:
            raise ValueError(f"Approved name {name!r} must resolve to one Revival Hub venue")

    counts = Counter()
    review_groups = {}
    resolved_events = []
    for event in events:
        name = normalize(event.get("venue_name"))
        address = (event.get("venue_address") or "").strip() or None
        candidates = by_name.get(name, ())
        match, status = choose_venue(address, candidates, name in approved_names)
        counts[status] += 1

        if match:
            event = {
                **event,
                "venue_address": address or match["address"],
                "revival_hub_venue_id": match["id"],
                "venue_latitude": match["lat"],
                "venue_longitude": match["lng"],
            }
        else:
            group_key = (status, name, address)
            group = review_groups.setdefault(group_key, {
                "reason": status,
                "M_venue_name": event.get("venue_name"),
                "M_address": address,
                "listing_count": 0,
                "revival_hub_candidates": [
                    {"id": venue["id"], "name": venue["name"], "address": venue["address"]}
                    for venue in candidates
                ],
            })
            group["listing_count"] += 1
        resolved_events.append(event)

    report = {
        "total_listings": len(events),
        "counts": dict(counts),
        "review": sorted(review_groups.values(), key=lambda group: (
            group["reason"], -group["listing_count"], group["M_venue_name"] or ""
        )),
    }
    return resolved_events, report


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("M", type=Path, help="Cleaned M JSON export")
    parser.add_argument("revival_hub", type=Path, help="Revival Hub moviedata.json")
    parser.add_argument("--output", type=Path, default=Path("M_events_with_venues.json"))
    parser.add_argument("--report", type=Path, default=Path("M_venue_review.json"))
    parser.add_argument(
        "--approve-venue", action="append", default=[], metavar="NAME",
        help="Allow filling blank addresses for this verified venue name; repeat as needed",
    )
    args = parser.parse_args()
    paths = (args.M, args.revival_hub, args.output, args.report)
    if len({path.resolve() for path in paths}) != len(paths):
        parser.error("Use separate input, output, and report paths.")

    try:
        events = json.loads(args.M.read_bytes())
        revival_hub = json.loads(args.revival_hub.read_bytes())
        if not isinstance(events, list) or not isinstance(revival_hub.get("venues"), list):
            raise ValueError("Expected a M event array and a Revival Hub venues array.")
        resolved, report = match_venues(
            events, revival_hub["venues"], {normalize(name) for name in args.approve_venue}
        )
        write_json(args.output, resolved)
        write_json(args.report, report)
    except (AttributeError, KeyError, OSError, TypeError, ValueError) as error:
        parser.exit(1, f"Venue matching failed: {error}\n")

    for status, count in sorted(report["counts"].items()):
        print(f"{status}: {count:,}")
    print(f"M events: {args.output.resolve()}")
    print(f"Venue review: {args.report.resolve()}")


if __name__ == "__main__":
    main()
