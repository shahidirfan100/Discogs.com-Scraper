export const DEFAULT_RESULTS_WANTED = 20;
export const DEFAULT_MAX_PAGES = 10;
export const SEARCH_PAGE_SIZE = 50;

export const URL_SEARCH_ALLOWED_PARAMS = [
    'q',
    'artist',
    'label',
    'genre',
    'style',
    'country',
    'year',
    'format',
    'catno',
    'barcode',
    'track',
    'title',
    'release_title',
    'credit',
    'anv',
];

const DATA_QUALITY_LABELS = {
    COMPLETE_AND_CORRECT: 'Complete and Correct',
    CORRECT: 'Correct',
    ENTIRELY_INCORRECT: 'Entirely Incorrect',
    NEEDS_MAJOR_CHANGES: 'Needs Major Changes',
    NEEDS_MINOR_CHANGES: 'Needs Minor Changes',
    NEEDS_VOTE: 'Needs Vote',
    UNKNOWN: 'Unknown',
};

export function normalizePositiveInt(value, fallback) {
    const parsed = Number.parseInt(String(value), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function pickFirstUrl(input) {
    const candidates = [];

    if (typeof input.url === 'string') candidates.push(input.url);
    if (typeof input.startUrl === 'string') candidates.push(input.startUrl);
    if (Array.isArray(input.startUrls)) {
        for (const item of input.startUrls) {
            if (typeof item === 'string') candidates.push(item);
            if (item && typeof item.url === 'string') candidates.push(item.url);
        }
    }

    for (const candidate of candidates) {
        if (!candidate || !candidate.trim()) continue;
        try {
            return new URL(candidate.trim()).toString();
        } catch {
            continue;
        }
    }

    return null;
}

export function parseDiscogsMode(rawUrl, keyword) {
    if (!rawUrl) {
        if (keyword && keyword.trim()) {
            return { mode: 'keyword', keyword: keyword.trim() };
        }
        throw new Error('Provide either "url" or "keyword" in the input.');
    }

    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'discogs.com' && !host.endsWith('.discogs.com')) {
        throw new Error(`Unsupported URL domain: ${parsed.hostname}. Use a Discogs URL.`);
    }

    const releaseIdFromQuery = parsed.searchParams.get('release_id');
    if (releaseIdFromQuery && /^\d+$/.test(releaseIdFromQuery)) {
        return { mode: 'release', releaseId: Number.parseInt(releaseIdFromQuery, 10), sourceUrl: rawUrl };
    }

    const masterIdFromQuery = parsed.searchParams.get('master_id');
    if (masterIdFromQuery && /^\d+$/.test(masterIdFromQuery)) {
        return { mode: 'master', masterId: Number.parseInt(masterIdFromQuery, 10), sourceUrl: rawUrl };
    }

    const path = parsed.pathname.toLowerCase();
    const releasePathMatch = path.match(/^\/release\/(\d+)/);
    if (releasePathMatch) {
        return { mode: 'release', releaseId: Number.parseInt(releasePathMatch[1], 10), sourceUrl: rawUrl };
    }

    const sellReleasePathMatch = path.match(/^\/sell\/release\/(\d+)/);
    if (sellReleasePathMatch) {
        return { mode: 'release', releaseId: Number.parseInt(sellReleasePathMatch[1], 10), sourceUrl: rawUrl };
    }

    const masterPathMatch = path.match(/^\/master\/(\d+)/);
    if (masterPathMatch) {
        return { mode: 'master', masterId: Number.parseInt(masterPathMatch[1], 10), sourceUrl: rawUrl };
    }

    const queryKeyword = parsed.searchParams.get('q');
    if (queryKeyword && queryKeyword.trim()) {
        return { mode: 'keyword', keyword: queryKeyword.trim(), sourceUrl: rawUrl };
    }

    if (path === '/sell/list' || path === '/sell/list/' || path === '/search' || path === '/search/') {
        const filters = {};
        for (const paramKey of URL_SEARCH_ALLOWED_PARAMS) {
            const value = parsed.searchParams.get(paramKey);
            if (value && value.trim()) {
                filters[paramKey] = value.trim();
            }
        }

        // If the user gave a generic list URL and a keyword, prefer the explicit keyword.
        if (!Object.keys(filters).length && keyword && keyword.trim()) {
            return { mode: 'keyword', keyword: keyword.trim(), sourceUrl: rawUrl };
        }

        return { mode: 'url_search', filters, sourceUrl: rawUrl };
    }

    if (keyword && keyword.trim()) {
        return { mode: 'keyword', keyword: keyword.trim(), sourceUrl: rawUrl };
    }

    throw new Error(
        'Could not infer scraping mode from URL. Provide a Discogs release, master, search, or sell-list URL, or pass "keyword".',
    );
}

export function buildSearchUrl(mode, pageNumber, pageSize = SEARCH_PAGE_SIZE) {
    const params = new URLSearchParams({
        type: 'release',
        limit: String(pageSize),
        page: String(pageNumber),
    });

    if (mode.mode === 'keyword') {
        params.set('q', mode.keyword);
    } else if (mode.mode === 'url_search') {
        for (const [key, value] of Object.entries(mode.filters || {})) {
            params.set(key, value);
        }
    } else {
        throw new Error(`Cannot build a search URL for mode: ${mode.mode}`);
    }

    return `https://www.discogs.com/search?${params.toString()}`;
}

function parseCount(value) {
    const parsed = Number.parseInt(String(value).replace(/,/g, ''), 10);
    return Number.isFinite(parsed) ? parsed : undefined;
}

export function extractCommunity(text) {
    const source = String(text || '');
    const stats = {};

    const haveWant = /Have:\s*([\d,]+)\s*Want:\s*([\d,]+)/.exec(source);
    if (haveWant) {
        stats.have = parseCount(haveWant[1]);
        stats.want = parseCount(haveWant[2]);
    }

    const rating = /Avg Rating:\s*([\d.]+)\s*\/\s*5\s*Ratings:\s*([\d,]+)/.exec(source);
    if (rating) {
        stats.ratingAverage = Number.parseFloat(rating[1]);
        stats.ratingCount = parseCount(rating[2]);
    }

    return compactDeep(stats) || {};
}

export function compactDeep(value) {
    if (value === null || value === undefined) return undefined;

    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length ? trimmed : undefined;
    }

    if (Array.isArray(value)) {
        const next = value.map((item) => compactDeep(item)).filter((item) => item !== undefined);
        return next.length ? next : undefined;
    }

    if (typeof value === 'object') {
        const entries = Object.entries(value)
            .map(([key, inner]) => [key, compactDeep(inner)])
            .filter(([, inner]) => inner !== undefined);

        if (!entries.length) return undefined;
        return Object.fromEntries(entries);
    }

    return value;
}

export function mapReleaseRecord({ modeContext, sourceUrl, keyword, release, stats, community }) {
    const artists = Array.isArray(release?.primaryArtists)
        ? release.primaryArtists.map((artist) => artist?.displayName || artist?.artist?.name).filter(Boolean)
        : undefined;

    const labels = Array.isArray(release?.labels)
        ? [...new Set(release.labels.map((item) => item?.label?.name || item?.displayName).filter(Boolean))]
        : undefined;

    const catno = Array.isArray(release?.labels)
        ? release.labels.find((item) => item?.catalogNumber)?.catalogNumber
        : undefined;

    const formats = Array.isArray(release?.formats)
        ? release.formats
              .map((format) => {
                  const descriptions = Array.isArray(format?.description)
                      ? format.description.filter(Boolean).join(', ')
                      : '';
                  return [format?.name, descriptions, format?.text].filter(Boolean).join(' - ');
              })
              .filter(Boolean)
        : undefined;

    const formatQuantity = Array.isArray(release?.formats)
        ? release.formats.reduce(
              (total, format) => total + (Number.parseInt(String(format?.quantity ?? '1'), 10) || 1),
              0,
          )
        : undefined;

    const imageNode = release?.images?.edges?.map((edge) => edge?.node).find(Boolean);
    const coverImage =
        imageNode?.fullsize?.sourceUrl ||
        imageNode?.thumbnail?.sourceUrl ||
        imageNode?.tiny?.sourceUrl ||
        imageNode?.sourceUrl;
    const thumb = imageNode?.tiny?.sourceUrl || imageNode?.thumbnail?.sourceUrl || coverImage;

    const released = typeof release?.released === 'string' ? release.released : undefined;
    const yearMatch = released?.match(/^(\d{4})/);
    const dataQuality = DATA_QUALITY_LABELS[release?.dataQuality];
    const hasListings = Number(stats?.listingsCount) > 0;
    let discogsUrl;
    if (release?.siteUrl) {
        discogsUrl = release.siteUrl.startsWith('http') ? release.siteUrl : `https://www.discogs.com${release.siteUrl}`;
    }

    const record = {
        query_mode: modeContext,
        source_url: sourceUrl,
        keyword,
        release_id: release?.discogsId,
        master_id: release?.masterRelease?.discogsId,
        title: release?.title,
        artists,
        year: yearMatch ? Number.parseInt(yearMatch[1], 10) : undefined,
        released,
        country: release?.country,
        genres: release?.genres,
        styles: release?.styles,
        labels,
        catno,
        formats,
        format_quantity: formatQuantity,
        num_for_sale: stats?.listingsCount,
        lowest_price_value: hasListings ? stats?.priceRangeMin : undefined,
        lowest_price_currency: hasListings ? stats?.currency : undefined,
        blocked_from_sale: release?.blockedFromSale,
        community_have: community?.have,
        community_want: community?.want,
        community_rating_average: community?.ratingAverage,
        community_rating_count: community?.ratingCount,
        data_quality: dataQuality,
        release_api_url: release?.discogsId ? `https://api.discogs.com/releases/${release.discogsId}` : undefined,
        discogs_url: discogsUrl,
        thumb,
        cover_image: coverImage,
        fetched_at: new Date().toISOString(),
    };

    return compactDeep(record);
}
