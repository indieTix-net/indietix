#!/usr/bin/env bash
# event-pages.sh -- list a venue's public event pages (the schema.org Event
# pages Google reads, at <name>.indietix.net/events/), read-only.
#
#   ./event-pages.sh [name] [--demo] [--check] [--all]
#
#   name     the venue's web address name (default: libertyhall; the demo's
#            is marquee)
#   --demo   the demo environment (indietix-boottest) instead of production
#   --check  also fetch every page over the web (HTTP status) and check the
#            fields Google needs on each (name, startDate, location +
#            address) and the ones it recommends (description, image,
#            offers, eventStatus, organizer)
#   --all    also list pages for shows already past (kept 7 days, never in
#            the sitemap)
#
# Reads the pages straight from the static site bucket; changes nothing.
# Pages are rebuilt on every Showtimes/Add Movie save and nightly at 3:30
# AM Chicago; to rebuild now (production):
#   aws lambda invoke --region us-east-2 --function-name QRScanner \
#     --cli-binary-format raw-in-base64-out \
#     --payload '{"indietixTask":"rebuild-event-pages"}' /dev/stdout
# Google's own check for one page: https://search.google.com/test/rich-results
set -euo pipefail

NAME="libertyhall"; DEMO=""; CHECK=""; ALL=""
for arg in "$@"; do
  case "$arg" in
    --demo) DEMO=1 ;;
    --check) CHECK=1 ;;
    --all) ALL=1 ;;
    -h|--help) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Unknown option: $arg (see --help)" >&2; exit 1 ;;
    *) NAME="$arg" ;;
  esac
done
[[ "$NAME" =~ ^[a-z0-9-]+$ ]] || { echo "Venue name should be like 'libertyhall'." >&2; exit 1; }

if [ -n "$DEMO" ]; then
  AWS_ARGS=(--profile indietix-sandbox --region us-west-1)
  BUCKET="indietix-boottest-qrscanner-static-site"
else
  AWS_ARGS=(--region us-east-2)
  BUCKET="qr-scanner-website-assets"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
if ! aws s3 sync "${AWS_ARGS[@]}" --quiet "s3://$BUCKET/venue-sites/$NAME/events/" "$TMP/events/"; then
  echo "Couldn't read s3://$BUCKET/venue-sites/$NAME/events/ (AWS login for this environment?)" >&2; exit 1
fi
if [ ! -f "$TMP/events/sitemap.xml" ]; then
  echo "No event pages for '$NAME'. Is Public event pages on in its Client Settings, and is the name right?" >&2; exit 1
fi

python3 -I - "$TMP/events" "${CHECK:-}" "${ALL:-}" <<'PY'
import json, os, re, sys, urllib.request, urllib.error
from datetime import datetime, timezone

root, check, show_all = sys.argv[1], bool(sys.argv[2]), bool(sys.argv[3])
sitemap = set(re.findall(r'<loc>([^<]+)</loc>', open(os.path.join(root, 'sitemap.xml')).read()))
now = datetime.now(timezone.utc)
short = lambda s: (s or '').rsplit('/', 1)[-1]

def ld(path):
    m = re.search(r'<script type="application/ld\+json">(.*?)</script>', open(path, encoding='utf-8').read(), re.S)
    return json.loads(m.group(1)) if m else None

def status(url):
    try:
        req = urllib.request.Request(url, method='GET', headers={'User-Agent': 'indietix-event-pages-check'})
        with urllib.request.urlopen(req, timeout=15) as r: return r.status
    except urllib.error.HTTPError as e: return e.code
    except Exception as e: return f'error ({e.__class__.__name__})'

events, problems, total, past = [], 0, 0, 0
for slug in sorted(os.listdir(root)):
    folder = os.path.join(root, slug)
    if not os.path.isdir(folder): continue
    rows, title = [], slug
    for f in sorted(os.listdir(folder)):
        if f == 'index.html' or not f.endswith('.html'): continue
        data = ld(os.path.join(folder, f))
        if not data:
            rows.append((None, f, 'NO STRUCTURED DATA', '', '', [])); problems += 1; continue
        title = data.get('name') or title
        start = datetime.fromisoformat(data.get('startDate'))
        is_past = start < now
        total += 1; past += is_past
        if is_past and not show_all: continue
        offers = data.get('offers') or {}
        offers = offers[0] if isinstance(offers, list) and offers else offers
        missing = [k for k in ('name', 'startDate') if not data.get(k)]
        loc = data.get('location') or {}
        if not loc.get('name') or not loc.get('address'): missing.append('location')
        warn = [k for k in ('description', 'image', 'offers', 'eventStatus', 'organizer') if not data.get(k)]
        rows.append((start, data.get('url', f), short(data.get('eventStatus')) or '?', short(offers.get('availability')),
                     'past' if is_past else ('in sitemap' if data.get('url') in sitemap else 'NOT IN SITEMAP'), missing + [w + '?' for w in warn]))
    if rows:
        events.append((slug, title, rows))

for slug, title, rows in events:
    print(f'\n{title}  ({len(rows)} showtime page{"s" if len(rows) != 1 else ""})')
    for start, url, st, avail, where, issues in rows:
        when = start.strftime('%a %b %d %Y %I:%M %p').replace(' 0', ' ') if start else '?'
        line = f'  {when:<26} {st:<17} {avail or "-":<10} {where:<14} {url}'
        if check and url.startswith('http'):
            code = status(url); line += f'  [{code}]'
            if code != 200: problems += 1
        if check and issues:
            hard = [i for i in issues if not i.endswith('?')]
            problems += bool(hard)
            line += '  missing: ' + ', '.join(issues)
        print(line)

base = min(sitemap, key=len) if sitemap else ''
print(f'\n{total} showtime pages ({past} past, kept 7 days), {len(events)} events listed, {len(sitemap)} addresses in the sitemap.')
print(f'List page: {base}   Sitemap: {base}sitemap.xml')
if check:
    for u in (base, base + 'sitemap.xml'):
        code = status(u); print(f'  {u} [{code}]'); problems += code != 200
    print('Problems: none' if not problems else f'Problems: {problems} (see above)')
    print('("field?" = recommended by Google but optional)')
sys.exit(1 if problems else 0)
PY
