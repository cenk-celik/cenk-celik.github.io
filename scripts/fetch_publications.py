#!/usr/bin/env python3
"""
Keep publications.json's *list* of publications current - add genuinely
new ones automatically, weekly. Nothing here touches citation counts,
h-index or i10-index any more: that whole approach (Google Scholar via
`scholarly`, first through GitHub-hosted runners, then a scraped free
proxy, then a self-hosted runner, then a local scheduled script) never
once reliably worked in production and has been dropped entirely - see
git history if the detail is ever useful again. metrics.json is gone;
the publications page no longer shows citation counts anywhere.

Source: Crossref's REST API (api.crossref.org), filtered to this site
owner's ORCID iD - no account, no API key, no registration, and no bot
detection to fight: this is a plain, documented, intentionally
automation-friendly public API, not a scrape. That's the whole reason
this can run on an ordinary GitHub-hosted Actions runner again rather
than needing a residential IP: Crossref doesn't care what kind of
machine asks it a question. Google Scholar has no equivalent - this
script only exists at all because Crossref does.

A request to `/works?filter=orcid:<id>` returns every work Crossref has
on file naming that ORCID iD as an author - for this ORCID iD, 20 records
as of writing, checked directly: some journal articles, some preprints,
and some things that are emphatically not publications in the sense this
site means - eLife specifically registers a DOI for each public review
and author response as well as the paper itself, and Crossref's `type`
for those is `peer-review` or `posted-content` with no useful distinction
from a real preprint at the `type` level alone - and protocols.io lab
protocols use `posted-content` too, for a third thing that isn't a
preprint either. That's dealt with by _classify() below rather than
trusted away: an explicit type allowlist, a DOI-prefix check for
protocols.io specifically, and a title-prefix check for the specific
eLife/PREreview boilerplate ("Author response:", "Editor's evaluation",
"Reviewer report", "Decision letter", "Public review") that shows up
under `posted-content` alongside genuine preprints.

Matching against what's already in publications.json is DOI-first (every
hand-curated entry already has one, bar a couple of conference abstracts
this script never touches anyway) since that's exact and unambiguous,
unlike title text. A DOI already present means nothing to do. A DOI
that's new but whose normalised title matches an existing entry usually
means the same paper under a second DOI - most often a preprint that has
since been formally published, since Crossref keeps the preprint's own
DOI live and searchable even after that happens. Auto-adding that as a
second, visually duplicate-looking entry is exactly the failure mode an
earlier version of this script was written to avoid, so it still is:
those cases are left out of publications.json and named in
sync-status.json instead, for a quick manual look - typically just
updating the existing entry's own `doi`/`url` by hand from preprint to
journal version, a one-line edit.

Everything else that passes the type filter and doesn't match an
existing DOI or title is a genuinely new publication and gets added
automatically: title, authors (best-effort "initials surname" formatting
to match this file's existing style, truncated to six names plus "et
al." past ten), year, venue, doi/url, and a type guessed from Crossref's
own `type`/`subtype` (`journal-article` -> "journal", `posted-content` ->
"preprint", `book-chapter` -> "book-chapter", `proceedings-article` and
`report` -> "journal", `monograph` -> "book-chapter"). `selected` is
always false - featuring a paper on the homepage stays a deliberate,
hand-made choice, never automatic. None of this is claimed to be
perfect: "review" vs plain "journal", the exact author list for a
twenty-author paper, a hand-written `venueAbbr` - all of that stays a
judgement call this script doesn't try to make, same as it's always been
for hand-added entries. Auto-added entries are a first draft, not a
final one; touching them up by hand afterwards is normal, not a bug
report.

On failure (Crossref unreachable, or an unexpected response shape) this
prints a warning and exits 0 without touching publications.json, so the
site keeps building from the last known-good list ("keep-last-good"). It
does still write sync-status.json (outcome + a plain-English reason) on
every run, success or failure, so a silent failure is visible straight
from `git log src/content/publications/sync-status.json`.

Since December 2026 this does two more things. (1) It also asks OpenAlex
for this ORCID iD's works and loads any DOI Crossref's ORCID search
missed straight from Crossref - the ORCID filter only finds papers whose
publisher deposited the iD, which misses real ones. (2) It lists each
paper once: when a preprint has a published version (eLife's versioned
DOIs, Crossref's `is-preprint-of`, or bioRxiv's own API), the preprint
entry is removed and the journal entry - added automatically if it isn't
there yet - keeps a "Preprint" link to it. Conference papers
(`proceedings-article`) are filed as `abstract`, which the page hides.

Run manually with: python scripts/fetch_publications.py
"""

from __future__ import annotations

import datetime
import json
import os
import re
import sys
from pathlib import Path

ORCID_ID = "0000-0001-8301-0172"
CROSSREF_URL = f"https://api.crossref.org/works?filter=orcid:{ORCID_ID}&rows=100"
# A descriptive User-Agent with a contact address, per Crossref's own
# etiquette (the "polite pool") - not required, but it's free reliability
# and costs one line. See https://api.crossref.org (their own docs page).
# The contact address is optional and never hardcoded here (this repo is
# public): set PUB_SYNC_MAILTO in the environment to send one, otherwise
# the request goes out with a plain client name, which works just as well.
_MAILTO = os.environ.get("PUB_SYNC_MAILTO", "").strip()
REQUEST_HEADERS = {
    "User-Agent": "publications-sync" + (f" (mailto:{_MAILTO})" if _MAILTO else "")
}

ROOT = Path(__file__).resolve().parent.parent
PUB_PATH = ROOT / "src" / "content" / "publications" / "publications.json"
STATUS_PATH = ROOT / "src" / "content" / "publications" / "sync-status.json"

# Crossref `type` values worth treating as a publication for this site.
# Deliberately excludes (among others actually seen on this ORCID iD's
# own record): `peer-review` (eLife's public reviews), `journal` and
# `book` (the container, not a work), `component`, `grant`, `dataset`.
ALLOWED_CROSSREF_TYPES = {
    "journal-article",
    "book-chapter",
    "posted-content",
    "proceedings-article",
    "report",
    "monograph",
}

# `posted-content` covers genuine preprints *and* eLife/PREreview-style
# review artefacts (author responses, editor's evaluations, decision
# letters, public reviews) under the same Crossref `type`. Crossref's own
# `subtype` field distinguishes these when present ("preprint" vs
# anything else); this title-prefix list is the fallback for the records
# that don't set `subtype` at all, based on the actual boilerplate titles
# eLife uses for these artefacts.
NON_PREPRINT_TITLE_PREFIXES = (
    "author response",
    "editor's evaluation",
    "editors' evaluation",
    "reviewer report",
    "decision letter",
    "public review",
)

CROSSREF_TYPE_TO_PUB_TYPE = {
    "journal-article": "journal",
    "book-chapter": "book-chapter",
    "posted-content": "preprint",  # overridden for protocols.io - see _classify()
    "proceedings-article": "abstract",  # conference paper: hidden on the page, like the hand-listed abstracts
    "report": "journal",
    "monograph": "book-chapter",
}

# protocols.io registers its own DOIs under `posted-content`, same
# Crossref `type` as a genuine preprint - seen for real on this ORCID
# iD's own record (a lab protocol already hand-listed here with `type:
# "protocol"`). DOI prefix is a reliable way to tell them apart from an
# actual preprint server; extend this if another protocol repository
# ever shows up on this ORCID iD.
PROTOCOL_DOI_PREFIXES = ("10.17504/",)  # protocols.io

# bioRxiv and medRxiv (10.1101/ historically, 10.64898/ from late 2026).
BIORXIV_DOI_PREFIXES = ("10.1101/", "10.64898/")


def normalise(title: str) -> str:
    """A stable-ish key for matching the same paper across sources.
    Strips a trailing version suffix ("... v1", "... V2") first - seen for
    real on this ORCID iD's own protocols.io entry, which Crossref titles
    with a "v1" the hand-curated publications.json entry never had, and
    which would otherwise defeat this exact dedup check."""
    title = re.sub(r"\s+v\d+$", "", title.strip(), flags=re.IGNORECASE)
    return re.sub(r"[^a-z0-9]+", "", title.lower())


def normalise_doi(doi: str) -> str:
    """DOIs are case-insensitive and sometimes show up with a full URL
    prefix; reduce to a bare lowercase DOI so comparisons are reliable."""
    doi = doi.strip().lower()
    for prefix in ("https://doi.org/", "http://doi.org/", "doi:"):
        if doi.startswith(prefix):
            doi = doi[len(prefix):]
    return doi


def write_status(outcome: str, message: str) -> None:
    """Written on every run, success or failure alike - see git history
    (this line survives from the previous approach) for why: a run that
    quietly failed still leaves a plain-English reason in `git log`,
    readable with no login to this repo, no GitHub Actions access."""
    status = {
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "outcome": outcome,
        "message": message,
    }
    STATUS_PATH.write_text(json.dumps(status, indent=2) + "\n", encoding="utf-8")


def format_publications(publications: list[dict]) -> str:
    """Serialise the same way the file has always been hand-formatted: one
    object per block, but each value (including the `authors` array) stays
    on a single line. Plain `json.dumps(..., indent=2)` would instead wrap
    every `authors` list onto one line per name, turning a small update
    into a huge, unreviewable diff."""
    lines = ["["]
    for i, pub in enumerate(publications):
        lines.append("  {")
        keys = list(pub.keys())
        for j, key in enumerate(keys):
            comma = "," if j < len(keys) - 1 else ""
            lines.append(f'    "{key}": {json.dumps(pub[key], ensure_ascii=False)}{comma}')
        lines.append("  }" + ("," if i < len(publications) - 1 else ""))
    lines.append("]")
    return "\n".join(lines) + "\n"


# --- Crossref -----------------------------------------------------------


def _classify(item: dict, doi: str) -> tuple[str, str] | None:
    """Returns (pub_type, venue) for a Crossref work worth listing on this
    site, or None to skip it entirely. All of the "is this actually a
    publication" judgement calls live here in one place, in order:

    1. Type allowlist - drops peer-review, dataset, grant, and the
       journal/book "container" records outright.
    2. `posted-content` from protocols.io is a lab protocol, not a
       preprint, despite sharing the same Crossref `type` - checked by
       DOI prefix, the reliable signal (see PROTOCOL_DOI_PREFIXES above).
    3. `posted-content` from anywhere else: Crossref's own `subtype` says
       "preprint" or it doesn't, and when it doesn't say anything at all,
       the title is checked against known non-preprint boilerplate
       (eLife's public reviews and author responses) as a fallback.
    """
    crossref_type = item.get("type", "")
    if crossref_type not in ALLOWED_CROSSREF_TYPES:
        return None

    if crossref_type == "posted-content" and doi.startswith(PROTOCOL_DOI_PREFIXES):
        return "protocol", "Protocol"

    if crossref_type == "posted-content":
        subtype = (item.get("subtype") or "").strip().lower()
        if subtype:
            if subtype != "preprint":
                return None
        else:
            title = ((item.get("title") or [""])[0] or "").strip().lower()
            if title.startswith(NON_PREPRINT_TITLE_PREFIXES):
                return None

    pub_type = CROSSREF_TYPE_TO_PUB_TYPE.get(crossref_type, "journal")
    venue = _guess_venue(item, pub_type, doi)
    return pub_type, venue


def _extract_year(item: dict) -> int | None:
    for key in ("published", "published-print", "published-online", "issued", "created"):
        parts = (item.get(key) or {}).get("date-parts")
        if parts and parts[0] and parts[0][0]:
            return int(parts[0][0])
    return None


def _format_authors(crossref_authors: list[dict]) -> list[str]:
    formatted = []
    for a in crossref_authors:
        family = (a.get("family") or "").strip()
        given = (a.get("given") or "").strip()
        if family:
            initials = " ".join(f"{part[0]}." for part in given.split() if part)
            formatted.append(f"{initials} {family}".strip())
            continue
        name = (a.get("name") or "").strip()  # consortium-style entries
        if name:
            formatted.append(name)
    if len(formatted) > 10:
        formatted = formatted[:6] + ["et al."]
    return formatted


def _slugify(text: str, max_len: int = 24) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:max_len].rstrip("-")


def _guess_venue(item: dict, pub_type: str, doi: str) -> str:
    container = item.get("container-title") or []
    if container and container[0].strip():
        return container[0].strip()
    if pub_type == "preprint":
        # Crossref omits container-title for preprints. bioRxiv and
        # medRxiv (both Cold Spring Harbor Laboratory) share the
        # 10.1101/ prefix, which covers every preprint seen on this
        # ORCID iD's record so far - a reasonable default, not a blind
        # guess, but still worth a second glance for anything from a
        # different preprint server.
        if doi.startswith(BIORXIV_DOI_PREFIXES):
            return "bioRxiv"
        institution = item.get("institution") or []
        if institution and institution[0].get("name"):
            return institution[0]["name"].strip()
        return "Preprint"
    return ""


def _make_id(first_author_family: str, year: int, venue: str, existing_ids: set[str]) -> str:
    base = re.sub(r"[^a-z0-9]+", "", first_author_family.lower()) or "pub"
    venue_slug = _slugify(venue) or "work"
    candidate = f"{base}{year}-{venue_slug}"
    final, n = candidate, 2
    while final in existing_ids:
        final = f"{candidate}-{n}"
        n += 1
    return final


def _get_json(url: str):
    """GET a JSON document, or None on any failure. Never raises."""
    try:
        import requests

        resp = requests.get(url, headers=REQUEST_HEADERS, timeout=20)
        resp.raise_for_status()
        return resp.json()
    except Exception:  # noqa: BLE001 - every secondary lookup is best-effort
        return None


def fetch_crossref_works() -> list[dict] | None:
    """Returns the raw list of Crossref work records for ORCID_ID, or
    None if the request failed outright. Never raises."""
    try:
        import requests

        resp = requests.get(CROSSREF_URL, headers=REQUEST_HEADERS, timeout=20)
        resp.raise_for_status()
        data = resp.json()
        return data["message"]["items"]
    except Exception as exc:  # noqa: BLE001 - network/JSON-shape failures are varied
        write_status("failed", f"could not fetch from Crossref: {exc}")
        print(f"Could not fetch from Crossref ({exc}).", file=sys.stderr)
        return None


def fetch_crossref_work(doi: str) -> dict | None:
    """One Crossref record by DOI, or None (not a Crossref DOI - Zenodo and
    figshare are DataCite - or the request failed)."""
    data = _get_json(f"https://api.crossref.org/works/{doi}")
    return (data or {}).get("message") or None


def fetch_openalex_dois() -> list[str]:
    """DOIs OpenAlex attributes to ORCID_ID. Crossref's ORCID filter only
    finds works whose publisher deposited the ORCID iD with the metadata,
    which silently misses real papers (seen on this record: Genome Biology
    2026, Cell Reports 2022). OpenAlex matches authors itself, so it fills
    that gap. Best-effort: on failure this returns [] and the run carries
    on with Crossref alone."""
    data = _get_json(
        f"https://api.openalex.org/works?filter=author.orcid:{ORCID_ID}&per-page=200&select=doi"
    )
    dois = []
    for work in (data or {}).get("results", []):
        if work.get("doi"):
            dois.append(normalise_doi(work["doi"]))
    return dois


def canonical_doi(doi: str) -> str:
    """eLife gives every version of a paper its own DOI (10.7554/elife.N.1,
    .2, .3) on top of the umbrella DOI (10.7554/elife.N). They are one
    paper, so compare them as one."""
    return re.sub(r"^(10\.7554/elife\.\d+)\.\d+$", r"\1", normalise_doi(doi))


_PUBLISHED_CACHE: dict[str, str | None] = {}


def published_doi_for(preprint_doi: str, crossref_item: dict | None) -> str | None:
    """The DOI of the published version of a preprint, or None if there
    isn't one (yet). Three signals, in order: eLife's versioned DOIs,
    Crossref's own `is-preprint-of` relation, and bioRxiv/medRxiv's API,
    which records the journal DOI once a preprint is published - and is the
    only one of the three that knows about most of them."""
    doi = normalise_doi(preprint_doi)
    if doi in _PUBLISHED_CACHE:
        return _PUBLISHED_CACHE[doi]

    result: str | None = None
    if canonical_doi(doi) != doi:
        result = canonical_doi(doi)

    if result is None:
        item = crossref_item or fetch_crossref_work(doi) or {}
        for rel in (item.get("relation") or {}).get("is-preprint-of", []):
            if rel.get("id"):
                result = normalise_doi(rel["id"])
                break

    if result is None and doi.startswith(BIORXIV_DOI_PREFIXES):
        for server in ("biorxiv", "medrxiv"):
            data = _get_json(f"https://api.biorxiv.org/details/{server}/{doi}")
            versions = (data or {}).get("collection") or []
            if versions:
                published = (versions[-1].get("published") or "").strip()
                if published and published.upper() != "NA":
                    result = normalise_doi(published)
                break

    _PUBLISHED_CACHE[doi] = result
    return result


def _clean_title(item: dict) -> str:
    # Crossref titles can carry JATS markup (<i>...</i>) and stray newlines
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", (item.get("title") or [""])[0] or "")).strip()


def _build_entry(item: dict, doi: str, pub_type: str, venue: str, existing_ids: set[str]) -> dict:
    year = _extract_year(item) or datetime.date.today().year
    authors = _format_authors(item.get("author", []))
    first_family = (item.get("author", [{}])[0].get("family") or "pub") if item.get("author") else "pub"
    entry_id = _make_id(first_family, year, venue, existing_ids)
    existing_ids.add(entry_id)
    return {
        "id": entry_id,
        "title": _clean_title(item),
        "authors": authors or ["Cenk Celik"],
        "year": year,
        "venue": venue,
        "type": pub_type,
        "doi": doi,
        "url": f"https://doi.org/{doi}",
        "pubmedUrl": None,
        "preprintUrl": f"https://doi.org/{doi}" if pub_type == "preprint" else None,
        "selected": False,
    }


def main() -> int:
    if not PUB_PATH.exists():
        write_status("failed", "publications.json not found in this checkout")
        print("publications.json not found; nothing to update.", file=sys.stderr)
        return 0

    items = fetch_crossref_works()
    if items is None:
        return 0

    # Every candidate record, keyed by DOI: Crossref's ORCID search first,
    # then anything OpenAlex knows about that Crossref's search missed.
    records: dict[str, dict] = {}
    for item in items:
        doi = normalise_doi(item.get("DOI", ""))
        if doi:
            records[doi] = item
    known = {canonical_doi(d) for d in records}
    from_openalex = 0
    for doi in fetch_openalex_dois():
        if canonical_doi(doi) in known:
            continue
        item = fetch_crossref_work(doi)
        if item:
            records[doi] = item
            known.add(canonical_doi(doi))
            from_openalex += 1

    publications = json.loads(PUB_PATH.read_text(encoding="utf-8"))
    before = format_publications(publications)
    existing_dois = {canonical_doi(p["doi"]) for p in publications if p.get("doi")}
    existing_titles = {normalise(p["title"]) for p in publications if p.get("title")}
    existing_ids = {p["id"] for p in publications if p.get("id")}

    added: list[str] = []
    possible_updates: list[str] = []  # human-readable titles, for the status message
    checked = 0

    def add_record(item: dict, doi: str) -> dict | None:
        classified = _classify(item, doi)
        if classified is None or not _clean_title(item):
            return None
        entry = _build_entry(item, doi, classified[0], classified[1], existing_ids)
        publications.append(entry)
        existing_dois.add(canonical_doi(doi))
        existing_titles.add(normalise(entry["title"]))
        added.append(entry["title"])
        return entry

    # --- 1. New works ---------------------------------------------------
    for doi, item in records.items():
        title = _clean_title(item)
        if not title:
            continue
        classified = _classify(item, doi)
        if classified is None:
            continue
        checked += 1
        if canonical_doi(doi) in existing_dois:
            continue
        if classified[0] == "preprint":
            published = published_doi_for(doi, item)
            if published and canonical_doi(published) in existing_dois:
                continue  # its published version is already listed
        if normalise(title) in existing_titles:
            possible_updates.append(title)
            continue
        add_record(item, doi)

    # --- 2. Preprints that have since been published ---------------------
    # A paper is listed once: when a journal version exists, the preprint
    # entry goes and the journal entry keeps a "Preprint" link to it.
    superseded: list[str] = []
    for pub in list(publications):
        if pub.get("type") != "preprint" or not pub.get("doi"):
            continue
        doi = normalise_doi(pub["doi"])
        published = published_doi_for(doi, records.get(doi))
        if not published:
            continue
        target = next(
            (p for p in publications
             if p is not pub and p.get("doi") and canonical_doi(p["doi"]) == canonical_doi(published)),
            None,
        )
        if target is None:
            item = records.get(published) or fetch_crossref_work(published)
            target = add_record(item, published) if item else None
        if target is None:
            continue  # couldn't load the journal record: keep the preprint for now
        if not target.get("preprintUrl"):
            target["preprintUrl"] = pub.get("url") or f"https://doi.org/{doi}"
        if pub.get("selected"):
            target["selected"] = True
        publications.remove(pub)
        superseded.append(pub["title"])

    after = format_publications(publications)
    if after != before:
        PUB_PATH.write_text(after, encoding="utf-8")

    parts = [f"checked {checked} record{'s' if checked != 1 else ''} for ORCID {ORCID_ID} (Crossref, plus {from_openalex} found only via OpenAlex)"]
    parts.append(f"added {len(added)} new: " + "; ".join(added[:5]) if added else "nothing new to add")
    if superseded:
        parts.append(f"removed {len(superseded)} preprint{'s' if len(superseded) != 1 else ''} now published: " + "; ".join(superseded[:5]))
    if possible_updates:
        uniq = sorted(set(possible_updates))
        parts.append(f"{len(uniq)} possible duplicate{'s' if len(uniq) != 1 else ''} to check by hand: " + "; ".join(uniq[:5]))
    write_status("ok", "; ".join(parts))
    print("; ".join(parts))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
