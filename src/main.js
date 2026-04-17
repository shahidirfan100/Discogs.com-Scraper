import { Actor, log } from 'apify';
import { Dataset } from 'crawlee';
import { gotScraping } from 'got-scraping';

const DEFAULT_RESULTS_WANTED = 20;
const DEFAULT_MAX_PAGES = 10;
const MAX_PER_PAGE = 50;
const REQUEST_TIMEOUT_MS = 30000;
const FAST_CONCURRENCY = 32;
const STATS_CONCURRENCY = 12;
const DETAIL_CONCURRENCY = 8;
const URL_SEARCH_ALLOWED_PARAMS = [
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

await Actor.init();

async function fetchJson(url, proxyConfiguration, maxRetries = 3) {
    let lastError;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl() : undefined;

        try {
            const response = await gotScraping({
                url,
                method: 'GET',
                proxyUrl,
                timeout: { request: REQUEST_TIMEOUT_MS },
                throwHttpErrors: false,
                retry: { limit: 0 },
                headers: {
                    Accept: 'application/json, text/plain, */*',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0',
                },
            });

            if (response.statusCode >= 200 && response.statusCode < 300) {
                return JSON.parse(response.body);
            }

            const shouldRetry = response.statusCode === 429 || response.statusCode >= 500;
            const bodyPreview = String(response.body || '').slice(0, 300);
            lastError = new Error(`HTTP ${response.statusCode} for ${url}. Body: ${bodyPreview}`);

            if (!shouldRetry || attempt === maxRetries) {
                throw lastError;
            }

            await new Promise((resolve) => {
                setTimeout(resolve, attempt * 700);
            });
        } catch (error) {
            lastError = error;

            if (attempt === maxRetries) {
                throw lastError;
            }

            await new Promise((resolve) => {
                setTimeout(resolve, attempt * 700);
            });
        }
    }

    throw lastError;
}

function normalizePositiveInt(value, fallback) {
    const parsed = Number.parseInt(String(value), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function pickFirstUrl(input) {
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

function parseDiscogsMode(rawUrl, keyword) {
    if (!rawUrl) {
        if (keyword && keyword.trim()) {
            return { mode: 'keyword', keyword: keyword.trim() };
        }
        throw new Error('Provide either "url" or "keyword" in the input.');
    }

    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith('discogs.com')) {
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

    if (path === '/sell/list' || path === '/sell/list/') {
        const filters = {};
        for (const paramKey of URL_SEARCH_ALLOWED_PARAMS) {
            const value = parsed.searchParams.get(paramKey);
            if (value && value.trim()) {
                filters[paramKey] = value.trim();
            }
        }

        // If the user gave a generic /sell/list URL and a keyword, prefer the explicit keyword.
        if (!Object.keys(filters).length && keyword && keyword.trim()) {
            return { mode: 'keyword', keyword: keyword.trim(), sourceUrl: rawUrl };
        }

        return { mode: 'url_search', filters, sourceUrl: rawUrl };
    }

    if (keyword && keyword.trim()) {
        return { mode: 'keyword', keyword: keyword.trim(), sourceUrl: rawUrl };
    }

    throw new Error(
        'Could not infer scraping mode from URL. Provide a Discogs sell/list URL with master_id or release_id, a release/master URL, or pass "keyword".',
    );
}

async function fetchKeywordCandidates({ keyword, resultsWanted, maxPages, proxyConfiguration }) {
    const candidates = [];

    for (let page = 1; page <= maxPages && candidates.length < resultsWanted; page++) {
        const perPage = Math.min(MAX_PER_PAGE, resultsWanted - candidates.length);
        const params = new URLSearchParams({
            type: 'release',
            q: keyword,
            page: String(page),
            per_page: String(perPage),
        });

        const endpoint = `https://api.discogs.com/database/search?${params.toString()}`;
        if (page === 1 || page % 5 === 0) {
            log.info(`Scanning keyword page ${page}`);
        }
        const payload = await fetchJson(endpoint, proxyConfiguration);
        const items = Array.isArray(payload?.results) ? payload.results : [];

        if (!items.length) break;

        for (const item of items) {
            if (candidates.length >= resultsWanted) break;
            const releaseId = Number.parseInt(String(item?.id || ''), 10);
            if (!Number.isFinite(releaseId)) continue;
            candidates.push({ releaseId, summary: item });
        }

        const totalPages = Number.parseInt(String(payload?.pagination?.pages || page), 10);
        if (Number.isFinite(totalPages) && page >= totalPages) break;
    }

    return candidates;
}

async function fetchUrlSearchCandidates({ filters, resultsWanted, maxPages, proxyConfiguration }) {
    const candidates = [];

    for (let page = 1; page <= maxPages && candidates.length < resultsWanted; page++) {
        const perPage = Math.min(MAX_PER_PAGE, resultsWanted - candidates.length);
        const params = new URLSearchParams({
            type: 'release',
            page: String(page),
            per_page: String(perPage),
        });

        for (const [key, value] of Object.entries(filters || {})) {
            params.set(key, value);
        }

        const endpoint = `https://api.discogs.com/database/search?${params.toString()}`;
        if (page === 1 || page % 5 === 0) {
            log.info(`Scanning URL-filtered page ${page}`);
        }
        const payload = await fetchJson(endpoint, proxyConfiguration);
        const items = Array.isArray(payload?.results) ? payload.results : [];

        if (!items.length) break;

        for (const item of items) {
            if (candidates.length >= resultsWanted) break;
            const releaseId = Number.parseInt(String(item?.id || ''), 10);
            if (!Number.isFinite(releaseId)) continue;
            candidates.push({ releaseId, summary: item });
        }

        const totalPages = Number.parseInt(String(payload?.pagination?.pages || page), 10);
        if (Number.isFinite(totalPages) && page >= totalPages) break;
    }

    return candidates;
}

async function fetchMasterCandidates({ masterId, resultsWanted, maxPages, proxyConfiguration }) {
    const candidates = [];

    for (let page = 1; page <= maxPages && candidates.length < resultsWanted; page++) {
        const perPage = Math.min(MAX_PER_PAGE, resultsWanted - candidates.length);
        const endpoint = `https://api.discogs.com/masters/${masterId}/versions?per_page=${perPage}&page=${page}`;
        if (page === 1 || page % 5 === 0) {
            log.info(`Scanning master versions page ${page}`);
        }

        const payload = await fetchJson(endpoint, proxyConfiguration);
        const versions = Array.isArray(payload?.versions) ? payload.versions : [];

        if (!versions.length) break;

        for (const version of versions) {
            if (candidates.length >= resultsWanted) break;
            const releaseId = Number.parseInt(String(version?.id || ''), 10);
            if (!Number.isFinite(releaseId)) continue;
            candidates.push({ releaseId, summary: version });
        }

        const totalPages = Number.parseInt(String(payload?.pagination?.pages || page), 10);
        if (Number.isFinite(totalPages) && page >= totalPages) break;
    }

    return candidates;
}

function compactDeep(value) {
    if (value === null || value === undefined) return undefined;

    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length ? trimmed : undefined;
    }

    if (Array.isArray(value)) {
        const next = value
            .map((item) => compactDeep(item))
            .filter((item) => item !== undefined);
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

function toDiscogsWebUrl(uriOrUrl) {
    if (!uriOrUrl) return undefined;
    if (/^https?:\/\//i.test(uriOrUrl)) return uriOrUrl;
    if (uriOrUrl.startsWith('/')) return `https://www.discogs.com${uriOrUrl}`;
    return undefined;
}

/**
 * Split an array into fixed-size chunks.
 * @param {Array<any>} items
 * @param {number} size
 * @returns {Array<Array<any>>}
 */
function chunkArray(items, size) {
    const chunks = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
}

function mapReleaseRecord({ modeContext, sourceUrl, keyword, summary, releaseData, statsData }) {
    const artistNames = Array.isArray(releaseData?.artists)
        ? releaseData.artists.map((artist) => artist?.name).filter(Boolean)
        : undefined;

    const labelNames = Array.isArray(releaseData?.labels)
        ? releaseData.labels.map((label) => label?.name).filter(Boolean)
        : undefined;

    const formats = Array.isArray(releaseData?.formats)
        ? releaseData.formats
              .map((format) => {
                  const descriptions = Array.isArray(format?.descriptions)
                      ? format.descriptions.filter(Boolean).join(', ')
                      : '';
                  return [format?.name, descriptions].filter(Boolean).join(' - ');
              })
              .filter(Boolean)
        : undefined;

    const lowestPriceValue = statsData?.lowest_price?.value ?? releaseData?.lowest_price;
    const lowestPriceCurrency = statsData?.lowest_price?.currency;

    const record = {
        query_mode: modeContext,
        source_url: sourceUrl,
        keyword,
        release_id: releaseData?.id,
        master_id: releaseData?.master_id ?? summary?.master_id,
        title: releaseData?.title ?? summary?.title,
        artists: artistNames,
        artists_sort: releaseData?.artists_sort,
        year: releaseData?.year ?? summary?.year,
        released: releaseData?.released ?? summary?.released,
        released_formatted: releaseData?.released_formatted,
        country: releaseData?.country ?? summary?.country,
        genres: releaseData?.genres ?? summary?.genre,
        styles: releaseData?.styles ?? summary?.style,
        labels: labelNames ?? summary?.label,
        catno: releaseData?.labels?.[0]?.catno ?? summary?.catno,
        formats,
        format_quantity: releaseData?.format_quantity,
        num_for_sale: statsData?.num_for_sale ?? releaseData?.num_for_sale,
        lowest_price_value: lowestPriceValue,
        lowest_price_currency: lowestPriceCurrency,
        blocked_from_sale: statsData?.blocked_from_sale ?? releaseData?.blocked_from_sale,
        community_have: releaseData?.community?.have ?? releaseData?.community?.in_collection ?? summary?.stats?.community?.in_collection,
        community_want: releaseData?.community?.want ?? releaseData?.community?.in_wantlist ?? summary?.stats?.community?.in_wantlist,
        community_rating_average: releaseData?.community?.rating?.average,
        community_rating_count: releaseData?.community?.rating?.count,
        data_quality: releaseData?.data_quality,
        status: releaseData?.status,
        release_api_url: releaseData?.resource_url ?? summary?.resource_url,
        discogs_url: toDiscogsWebUrl(releaseData?.uri ?? summary?.uri),
        thumb: releaseData?.thumb ?? summary?.thumb,
        cover_image: summary?.cover_image,
        date_added: releaseData?.date_added,
        date_changed: releaseData?.date_changed,
        fetched_at: new Date().toISOString(),
    };

    return compactDeep(record);
}

function mapSummaryRecord({ modeContext, sourceUrl, keyword, summary, releaseId, statsData }) {
    const formats = Array.isArray(summary?.formats)
        ? summary.formats
              .map((format) => {
                  const descriptions = Array.isArray(format?.descriptions)
                      ? format.descriptions.filter(Boolean).join(', ')
                      : '';
                  return [format?.name, descriptions].filter(Boolean).join(' - ');
              })
              .filter(Boolean)
        : undefined;

    const record = {
        query_mode: modeContext,
        source_url: sourceUrl,
        keyword,
        release_id: releaseId,
        master_id: summary?.master_id,
        title: summary?.title,
        year: summary?.year,
        country: summary?.country,
        genres: summary?.genre,
        styles: summary?.style,
        labels: summary?.label,
        catno: summary?.catno,
        formats,
        format_quantity: summary?.format_quantity,
        num_for_sale: statsData?.num_for_sale,
        lowest_price_value: statsData?.lowest_price?.value,
        lowest_price_currency: statsData?.lowest_price?.currency,
        blocked_from_sale: statsData?.blocked_from_sale,
        community_have: summary?.community?.have ?? summary?.stats?.community?.in_collection,
        community_want: summary?.community?.want ?? summary?.stats?.community?.in_wantlist,
        release_api_url: summary?.resource_url,
        discogs_url: toDiscogsWebUrl(summary?.uri),
        thumb: summary?.thumb,
        cover_image: summary?.cover_image,
        fetched_at: new Date().toISOString(),
    };

    return compactDeep(record);
}

async function run() {
    const input = (await Actor.getInput()) ?? {};
    const {
        keyword,
        results_wanted: resultsWantedRaw = DEFAULT_RESULTS_WANTED,
        max_pages: maxPagesRaw = DEFAULT_MAX_PAGES,
        fetch_release_details: fetchReleaseDetailsInput = false,
        fetch_marketplace_stats: fetchMarketplaceStatsInput = false,
        proxyConfiguration: proxyConfigurationInput,
    } = input;

    const resultsWanted = normalizePositiveInt(resultsWantedRaw, DEFAULT_RESULTS_WANTED);
    const maxPages = normalizePositiveInt(maxPagesRaw, DEFAULT_MAX_PAGES);
    const selectedUrl = pickFirstUrl(input);
    const mode = parseDiscogsMode(selectedUrl, keyword);
    let fetchReleaseDetails = mode.mode === 'release'
        ? true
        : Boolean(fetchReleaseDetailsInput);
    let fetchMarketplaceStats = Boolean(fetchMarketplaceStatsInput);

    const isSearchLikeMode = mode.mode === 'keyword' || mode.mode === 'url_search' || mode.mode === 'master';
    const isHighVolume = resultsWanted > 100 || maxPages > 5;

    if (isSearchLikeMode && isHighVolume) {
        if (fetchReleaseDetails) {
            fetchReleaseDetails = false;
            log.warning('Auto-disabled release detail fetch for high-volume search mode to keep runs fast and reliable');
        }

        if (fetchMarketplaceStats) {
            fetchMarketplaceStats = false;
            log.warning('Auto-disabled marketplace stats fetch for high-volume search mode to keep runs fast and reliable');
        }
    }

    const proxyConfiguration = proxyConfigurationInput
        ? await Actor.createProxyConfiguration(proxyConfigurationInput)
        : undefined;

    const candidates = [];

    if (mode.mode === 'release') {
        candidates.push({ releaseId: mode.releaseId, summary: {} });
    } else if (mode.mode === 'master') {
        const masterCandidates = await fetchMasterCandidates({
            masterId: mode.masterId,
            resultsWanted,
            maxPages,
            proxyConfiguration,
        });
        candidates.push(...masterCandidates);
    } else if (mode.mode === 'url_search') {
        const urlCandidates = await fetchUrlSearchCandidates({
            filters: mode.filters,
            resultsWanted,
            maxPages,
            proxyConfiguration,
        });
        candidates.push(...urlCandidates);
    } else {
        const keywordCandidates = await fetchKeywordCandidates({
            keyword: mode.keyword,
            resultsWanted,
            maxPages,
            proxyConfiguration,
        });
        candidates.push(...keywordCandidates);
    }

    const uniqueCandidates = [];
    const seen = new Set();
    for (const candidate of candidates) {
        if (seen.has(candidate.releaseId)) continue;
        seen.add(candidate.releaseId);
        uniqueCandidates.push(candidate);
        if (uniqueCandidates.length >= resultsWanted) break;
    }

    if (!uniqueCandidates.length && mode.mode === 'release') {
        uniqueCandidates.push({ releaseId: mode.releaseId, summary: {} });
    }

    if (!uniqueCandidates.length) {
        throw new Error('No releases found for the provided input. Try a different URL or keyword.');
    }

    log.info(`Resolved ${uniqueCandidates.length} candidate release IDs using mode: ${mode.mode}`);
    if (!fetchReleaseDetails) {
        log.info('Release detail fetch is disabled for faster extraction');
    }
    if (!fetchMarketplaceStats) {
        log.info('Marketplace stats fetch is disabled for faster extraction');
    }

    let pushed = 0;

    let statsMisses = 0;
    let detailFallbacks = 0;

    let effectiveConcurrency = FAST_CONCURRENCY;
    if (fetchMarketplaceStats) {
        effectiveConcurrency = STATS_CONCURRENCY;
    }
    if (fetchReleaseDetails) {
        effectiveConcurrency = DETAIL_CONCURRENCY;
    }

    const chunks = chunkArray(uniqueCandidates, effectiveConcurrency);
    log.info(`Processing ${chunks.length} chunk(s) with concurrency ${effectiveConcurrency}`);

    for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        let chunkStatsMisses = 0;
        let chunkDetailFallbacks = 0;

        const settledChunk = await Promise.allSettled(
            chunk.map(async (candidate) => {
                const statsEndpoint = `https://api.discogs.com/marketplace/stats/${candidate.releaseId}`;

                let statsData = {};
                if (fetchMarketplaceStats) {
                    statsData = await fetchJson(statsEndpoint, proxyConfiguration).catch(() => {
                        chunkStatsMisses++;
                        return {};
                    });
                }

                if (!fetchReleaseDetails) {
                    return mapSummaryRecord({
                        modeContext: mode.mode,
                        sourceUrl: mode.sourceUrl,
                        keyword: mode.keyword,
                        summary: candidate.summary,
                        releaseId: candidate.releaseId,
                        statsData,
                    });
                }

                const releaseEndpoint = `https://api.discogs.com/releases/${candidate.releaseId}`;
                try {
                    const releaseData = await fetchJson(releaseEndpoint, proxyConfiguration);

                    return mapReleaseRecord({
                        modeContext: mode.mode,
                        sourceUrl: mode.sourceUrl,
                        keyword: mode.keyword,
                        summary: candidate.summary,
                        releaseData,
                        statsData,
                    });
                } catch {
                    // Fallback keeps dataset output stable even when release detail endpoint is throttled.
                    chunkDetailFallbacks++;
                    return mapSummaryRecord({
                        modeContext: mode.mode,
                        sourceUrl: mode.sourceUrl,
                        keyword: mode.keyword,
                        summary: candidate.summary,
                        releaseId: candidate.releaseId,
                        statsData,
                    });
                }
            }),
        );

        const mappedChunk = [];
        for (const result of settledChunk) {
            if (result.status === 'fulfilled') {
                mappedChunk.push(result.value);
            }
        }

        const cleanBatch = mappedChunk.filter((item) => item && Object.keys(item).length > 0);
        if (cleanBatch.length > 0) {
            await Dataset.pushData(cleanBatch);
            pushed += cleanBatch.length;
        }

        statsMisses += chunkStatsMisses;
        detailFallbacks += chunkDetailFallbacks;

        if ((i + 1) % 3 === 0 || i === chunks.length - 1) {
            log.info(`Progress: ${pushed}/${uniqueCandidates.length} saved`);
        }
    }

    if (statsMisses > 0) {
        log.info(`Marketplace stats were unavailable for ${statsMisses} releases`);
    }

    if (detailFallbacks > 0) {
        log.warning(`Release detail fetch failed for ${detailFallbacks} releases; summary fallback was used`);
    }

    if (pushed === 0) {
        throw new Error('No records were saved. Adjust the URL filters, keyword, proxy settings, or enable fewer restrictive filters.');
    }

    log.info(`Done. Saved ${pushed} release records.`);
}

try {
    await run();
} finally {
    await Actor.exit();
}
