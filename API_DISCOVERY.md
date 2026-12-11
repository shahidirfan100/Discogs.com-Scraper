# API Discovery

## Target

- URL: https://www.discogs.com
- Goal: collect release, master version, and marketplace data without a Discogs account or personal token.

## Selected API (primary)

- `GET https://www.discogs.com/search?type=release&limit=50&page=N&q=...` for keyword and filtered discovery.
- `POST https://www.discogs.com/service/catalog/api/graphql` with persisted queries for release and master data.
- `GET https://www.discogs.com/api/shop-page-api/market/release/{id}` for live listing count and price range.
- `GET https://www.discogs.com/release/{id}` for community have, want, and rating counts.

## Request contract

- Client: Patchright with system Chrome, headful. The Apify Playwright Chrome image provides Chrome and Xvfb.
- Required browser state: a normal Discogs page visit before the same-origin JSON calls. The homepage or a search page is enough.
- GraphQL operation `InitialReleaseData`:
    - variables: `{ "discogsId": <release id> }`
    - persisted hash: `a3538830a7c3878aed727402b3b9fd6217b962d706d72ad50092d893fcd1335a`
- GraphQL operation `MasterReleaseVersionsSearch`:
    - variables: `{ "discogsId": <master id>, "search": "", "countries": [], "formats": [], "labelIds": [], "years": [] }`
    - persisted hash: `7507b4cfe8a15cf850dcb2ea2773caf0fcaed35c63f7a8c02c98bd28313870b6`
- Query hashes change when Discogs deploys a new frontend. The Actor reads the current `main.<hash>.js` bundle from a release page and refreshes the hashes when the endpoint rejects the stored query ID.
- Search pagination: `page` and `limit`. A limit of 50 returns 50 release IDs per page.
- Request pacing: sequential browser calls. No parallel enrichment.
- Proxy: Apify Residential is the default. The direct cloud IP reaches the search page but gets `403` on the GraphQL endpoint.
- Unblocker terminates TLS with its own certificate and returned `ERR_TOO_MANY_RETRIES`; it is not the selected proxy.

## Response shape

GraphQL release fields used:

| Field                                                   | Use                           |
| ------------------------------------------------------- | ----------------------------- |
| `discogsId`, `title`, `siteUrl`, `released`, `country`  | Core identity and dates       |
| `primaryArtists[].displayName`                          | `artists`                     |
| `labels[].label.name`, `labels[].catalogNumber`         | `labels`, `catno`             |
| `formats[]` (`name`, `description`, `text`, `quantity`) | `formats`, `format_quantity`  |
| `genres`, `styles`, `blockedFromSale`, `dataQuality`    | Classification and sale state |
| `masterRelease.discogsId`                               | `master_id`                   |
| `images.edges[].node.tiny/fullsize.sourceUrl`           | `thumb`, `cover_image`        |

Shop API response:

```json
{
    "artistName": "Rick Astley",
    "currency": "USD",
    "format": "Vinyl",
    "listingsCount": 118,
    "priceRangeMax": 99999,
    "priceRangeMin": 1,
    "reason": null,
    "thumbnailUrl": "https://i.discogs.com/...",
    "title": "Never Gonna Give You Up"
}
```

Release page community text:

```text
Statistics Have: 4,203 Want: 596 Avg Rating: 3.88 / 5 Ratings: 252
```

## Pagination

Search pages use `page` and `limit`. The run stops at the requested record cap, an empty page, or `max_pages`. Master versions come back in one GraphQL response; the Actor caps the list at `results_wanted`.

## Field mapping

| Dataset field                                                                            | Source                          |
| ---------------------------------------------------------------------------------------- | ------------------------------- |
| `release_id`, `master_id`, `title`, `released`, `country`, `genres`, `styles`            | GraphQL release                 |
| `artists`, `labels`, `catno`, `formats`, `format_quantity`                               | GraphQL release                 |
| `year`                                                                                   | First four digits of `released` |
| `num_for_sale`, `lowest_price_value`, `lowest_price_currency`                            | Shop API                        |
| `community_have`, `community_want`, `community_rating_average`, `community_rating_count` | Release page text               |
| `discogs_url`, `thumb`, `cover_image`                                                    | GraphQL release                 |
| `release_api_url`                                                                        | Constructed from `release_id`   |

## Rejected candidates

- Official API (`api.discogs.com/database/search`, `/releases/{id}`, `/marketplace/stats/{id}`): every endpoint returns `401` without a personal token.
- Plain HTTP page requests: Cloudflare returns `403 Just a moment...`.
- Headless Patchright Chromium: search loaded, GraphQL and shop calls returned `403`.
- Headful plain Playwright Chromium: search loaded, first GraphQL batch returned `403`.
- Impit with Firefox profile: shop API returned `200` once, GraphQL and page requests returned `403`.
- Public data dumps at `data.discogs.com`: monthly multi-gigabyte XML files, not usable for a per-run keyword search.
- `/service/discovery/api/graphql`: returns `403 Unsupported query` for introspection and is Cloudflare-protected for direct HTTP.
- Arbitrary GraphQL queries on the catalog endpoint: `403 No query ID given`; only persisted queries are accepted.

## Transport matrix (2026-12-11)

| Client                            | Mode     | Search page | GraphQL   |
| --------------------------------- | -------- | ----------- | --------- |
| Real Chrome via browser extension | headful  | 200         | 5/5 200   |
| Patchright + system Chrome        | headful  | 200         | 20/20 200 |
| Patchright + bundled Chromium     | headless | 403         | 0/5 200   |
| Playwright Chromium               | headful  | 200         | 0/5 200   |
| Node fetch / got-scraping / impit | HTTP     | 403         | 403       |
| Apify cloud, direct IP            | headful  | 200         | 403       |
| Apify cloud, Apify Residential    | headful  | 200         | 3/3 200   |

## Failure log

- 2026-12-11 | Actor saved no data | the official API returned `401 You must authenticate` on all four endpoints | replaced token-dependent API calls with public browser sources | local keyword, release, master, and URL-filter runs saved records.
- 2026-12-11 | Direct page and JSON requests returned Cloudflare `403` | the site blocks plain HTTP and headless clients | switched to Patchright with headful system Chrome | 20 release pages and 20 GraphQL calls passed.
- 2026-12-11 | A hardcoded GraphQL hash will break after a frontend deploy | persisted query IDs change with the bundle | added hash refresh from `main.<hash>.js` at runtime | a deliberately wrong hash refreshed and the run succeeded.
- 2026-12-11 | Release mode could save ID-only rows | old code fell back to an empty summary | records are built from GraphQL data only; missing releases are skipped and the run fails if nothing is saved | nonexistent release ID exits 1.
- 2026-12-11 | Cloud build 1.0.1 saved 0 records | the direct Apify IP loaded search but GraphQL returned 403 | defaulted runs to Apify Residential and handled Unblocker TLS termination; recorded that Unblocker still retries | build 1.0.4 with the default proxy saved 3 records in 36s.
