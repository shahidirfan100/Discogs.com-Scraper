# API Discovery

## Target
- URL: https://www.discogs.com/sell/list
- Goal: Replace HTML/browser extraction with direct JSON API collection.

## Discovery Process

### 1. URLScan analysis
- URLScan search query used:
  - `task.url:"https://www.discogs.com/sell/list"`
- Working public scan:
  - `https://urlscan.io/api/v1/result/0197e659-1dee-72df-9e17-439c6dc68e80/`
- Observation:
  - Captured requests were mostly static assets and tracking resources.
  - No replayable hidden listing JSON endpoint was exposed from that scan.

### 2. Direct endpoint probing
- `https://api.discogs.com/marketplace/search?...`
  - Result: `You must authenticate to access this resource.`
  - Rejected for public actor reliability because it requires user auth.
- `https://api.discogs.com/database/search?type=release&q=<keyword>&page=<n>&per_page=<n>`
  - Result: Works without auth and returns paginated JSON release candidates.
- `https://api.discogs.com/masters/<master_id>/versions?page=<n>&per_page=<n>`
  - Result: Works without auth and maps cleanly from `sell/list?master_id=...` URLs.
- `https://api.discogs.com/releases/<release_id>`
  - Result: Works without auth and returns rich release metadata.
- `https://api.discogs.com/marketplace/stats/<release_id>`
  - Result: Works without auth and returns active listing count and lowest price.

## Selected API
- Endpoint family:
  - `GET /database/search` (keyword mode)
  - `GET /masters/{master_id}/versions` (sell-list master URL mode)
  - `GET /releases/{release_id}` (record enrichment)
  - `GET /marketplace/stats/{release_id}` (marketplace metrics)
- Auth:
  - None required for selected endpoints.
- Pagination:
  - `page` and `per_page` supported for search and master versions endpoints.
- Why selected:
  - Publicly accessible, stable JSON, pagination support, and rich metadata.

## Candidate Scoring

| Candidate | JSON | Fields | No Auth | Pagination | Score |
|---|---:|---:|---:|---:|---:|
| Marketplace Search (`/marketplace/search`) | 30 | 25 | 0 | 15 | 70 (Rejected: auth required) |
| Database Search (`/database/search`) | 30 | 25 | 20 | 15 | 90 |
| Master Versions (`/masters/{id}/versions`) | 30 | 25 | 20 | 15 | 90 |
| Release Details (`/releases/{id}`) | 30 | 25 | 20 | 0 | 75 |
| Marketplace Stats (`/marketplace/stats/{id}`) | 30 | 10 | 20 | 0 | 60 |

## Final Implementation Strategy
- URL input mode:
  - `sell/list?master_id=...` -> `/masters/{id}/versions` then per-release enrich.
  - `sell/list?release_id=...` or `/release/{id}` -> direct per-release enrich.
  - `/master/{id}` -> `/masters/{id}/versions` then per-release enrich.
- Keyword mode:
  - `/database/search` -> per-release enrich.
- Enrichment:
  - Merge `/releases/{id}` and `/marketplace/stats/{id}`.
- Output quality:
  - Remove null/undefined/empty-string fields before dataset push.
