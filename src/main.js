import { Actor, log } from 'apify';
import { Dataset } from 'crawlee';
import { chromium } from 'patchright';

import {
    buildSearchUrl,
    DEFAULT_MAX_PAGES,
    DEFAULT_RESULTS_WANTED,
    extractCommunity,
    mapReleaseRecord,
    normalizePositiveInt,
    parseDiscogsMode,
    pickFirstUrl,
} from './discogs.js';

const GRAPHQL_URL = '/service/catalog/api/graphql';
// Extracted from https://catalog-assets.discogs.com/main.<hash>.js on 2026-12-11.
const GRAPHQL_HASHES = {
    InitialReleaseData: 'a3538830a7c3878aed727402b3b9fd6217b962d706d72ad50092d893fcd1335a',
    MasterReleaseVersionsSearch: '7507b4cfe8a15cf850dcb2ea2773caf0fcaed35c63f7a8c02c98bd28313870b6',
};
const HASH_SOURCE_RELEASE_ID = 249504;
const CHALLENGE_TITLE = /just a moment|attention required/i;
const NAV_TIMEOUT_MS = 45000;

await Actor.init();

async function refreshGraphqlHashes(page) {
    await gotoDiscogs(page, `https://www.discogs.com/release/${HASH_SOURCE_RELEASE_ID}`);
    const mainUrl = await page.evaluate(() =>
        [...document.scripts]
            .map((script) => script.src)
            .find((src) => /catalog-assets\.discogs\.com\/main\..*\.js/.test(src)),
    );

    if (!mainUrl) throw new Error('Could not locate the Discogs catalog bundle for a query hash refresh');

    const response = await fetch(mainUrl);
    if (!response.ok) throw new Error(`Could not download the Discogs catalog bundle (HTTP ${response.status})`);

    const source = await response.text();
    const operationIndex = source.indexOf('"InitialReleaseData":"');
    const parseStart = operationIndex >= 0 ? source.lastIndexOf("JSON.parse('", operationIndex) : -1;
    const parseEnd = operationIndex >= 0 ? source.indexOf("')", operationIndex) : -1;
    if (parseStart < 0 || parseEnd < 0) {
        throw new Error('Could not read query hashes from the Discogs catalog bundle');
    }

    const raw = source.slice(parseStart + "JSON.parse('".length, parseEnd);
    const hashes = JSON.parse(raw.replace(/\\'/g, "'"));
    for (const operationName of Object.keys(GRAPHQL_HASHES)) {
        if (hashes[operationName]) GRAPHQL_HASHES[operationName] = hashes[operationName];
    }

    log.warning('Discogs changed its frontend queries; refreshed the query hashes for this run');
}

async function gotoDiscogs(page, url) {
    let lastError;

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
            let challenged = true;
            for (let check = 0; check < 5; check++) {
                const title = await page.title();
                if (!CHALLENGE_TITLE.test(title)) {
                    challenged = false;
                    break;
                }
                await page.waitForTimeout(2000);
            }

            const status = response?.status();
            if (!challenged && status !== 403 && status !== 429) return response;
            lastError = new Error(`Discogs challenge or block did not clear for ${url} (HTTP ${status})`);
        } catch (error) {
            lastError = error;
        }

        if (attempt < 2) await page.waitForTimeout(3000);
    }

    throw lastError;
}

async function bootstrap(page) {
    try {
        await gotoDiscogs(page, 'https://www.discogs.com/');
    } catch {
        await gotoDiscogs(page, buildSearchUrl({ mode: 'keyword', keyword: 'music' }, 1, 1));
    }
}

async function graphqlOnce(page, operationName, variables) {
    const hash = GRAPHQL_HASHES[operationName];
    const result = await page.evaluate(
        async ({ url, operationName: name, variables: vars, sha256Hash }) => {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json' },
                body: JSON.stringify({
                    operationName: name,
                    variables: vars,
                    extensions: { persistedQuery: { version: 1, sha256Hash } },
                }),
            });
            return { status: response.status, text: await response.text() };
        },
        { url: GRAPHQL_URL, operationName, variables, sha256Hash: hash },
    );

    if (result.status === 400 || result.status === 404) {
        const error = new Error(`Discogs GraphQL ${operationName} returned HTTP ${result.status}`);
        error.hashRefresh = true;
        throw error;
    }

    if (result.status === 403) {
        if (/No query ID|query ID|PersistedQuery/i.test(result.text)) {
            const error = new Error(`Discogs rejected the ${operationName} query ID`);
            error.hashRefresh = true;
            throw error;
        }
        throw new Error(
            `Discogs GraphQL ${operationName} returned HTTP 403. Cloudflare blocked the request; the browser session was not cleared.`,
        );
    }

    if (result.status !== 200) {
        throw new Error(`Discogs GraphQL ${operationName} returned HTTP ${result.status}.`);
    }

    let payload;
    try {
        payload = JSON.parse(result.text);
    } catch {
        throw new Error(`Discogs GraphQL ${operationName} returned a non-JSON body.`);
    }

    if (payload.errors?.length) {
        const message = payload.errors.map((error) => error.message).join('; ');
        if (/persisted|query/i.test(message)) {
            const error = new Error(`Discogs changed its ${operationName} query: ${message}`);
            error.hashRefresh = true;
            throw error;
        }
        throw new Error(`Discogs GraphQL ${operationName} error: ${message}`);
    }

    return payload.data;
}

async function graphql(page, operationName, variables) {
    try {
        return await graphqlOnce(page, operationName, variables);
    } catch (error) {
        if (!error.hashRefresh) throw error;
        await refreshGraphqlHashes(page);
        return graphqlOnce(page, operationName, variables);
    }
}

async function fetchShopStats(page, releaseId) {
    const result = await page.evaluate(async (id) => {
        const response = await fetch(`/api/shop-page-api/market/release/${id}`, {
            headers: { accept: 'application/json' },
        });
        return { status: response.status, text: await response.text() };
    }, releaseId);

    if (result.status === 404) return null;
    if (result.status !== 200) {
        throw new Error(`Discogs marketplace stats returned HTTP ${result.status} for release ${releaseId}`);
    }

    try {
        return JSON.parse(result.text);
    } catch {
        return null;
    }
}

async function fetchRelease(page, releaseId) {
    const data = await graphql(page, 'InitialReleaseData', { discogsId: releaseId });
    return data?.release || null;
}

async function fetchCommunity(page, releaseId) {
    await gotoDiscogs(page, `https://www.discogs.com/release/${releaseId}`);
    const text = await page.evaluate(() => document.body.innerText);
    return extractCommunity(text);
}

async function collectReleaseIds(page) {
    return page.evaluate(() => {
        const seen = new Set();
        for (const anchor of document.querySelectorAll('a[href*="/release/"]')) {
            const match = anchor.getAttribute('href')?.match(/\/release\/(\d+)/);
            if (match) seen.add(Number(match[1]));
        }
        return [...seen];
    });
}

async function fetchSearchIds(page, mode, resultsWanted, maxPages) {
    const ids = [];
    const seen = new Set();

    for (let pageNumber = 1; pageNumber <= maxPages && ids.length < resultsWanted; pageNumber++) {
        await gotoDiscogs(page, buildSearchUrl(mode, pageNumber));
        await page.waitForSelector('a[href*="/release/"]', { timeout: 15000 }).catch(() => {});

        const pageIds = await collectReleaseIds(page);
        if (!pageIds.length) break;

        const before = ids.length;
        for (const releaseId of pageIds) {
            if (seen.has(releaseId)) continue;
            seen.add(releaseId);
            ids.push(releaseId);
            if (ids.length >= resultsWanted) break;
        }

        log.info(`Search page ${pageNumber}: ${pageIds.length} releases found, ${ids.length} unique so far`);
        if (ids.length === before) break;
    }

    return ids.slice(0, resultsWanted);
}

async function fetchMasterIds(page, masterId, resultsWanted) {
    const data = await graphql(page, 'MasterReleaseVersionsSearch', {
        discogsId: masterId,
        search: '',
        countries: [],
        formats: [],
        labelIds: [],
        years: [],
    });

    const versionSearch = data?.masterRelease?.versionsSearch;
    const ids = (versionSearch?.releases || []).map((release) => release?.discogsId).filter(Boolean);

    if (versionSearch?.totalCount > ids.length) {
        log.warning(`Master has ${versionSearch.totalCount} versions; Discogs returned ${ids.length} in this response`);
    }

    return ids.slice(0, resultsWanted);
}

function shouldDisableHeavyFetches(candidateCount) {
    return candidateCount > 100;
}

async function createProxy(proxyInput) {
    if (!proxyInput || !Object.keys(proxyInput).length || proxyInput.useApifyProxy === false) return undefined;

    const proxyConfiguration = await Actor.createProxyConfiguration(proxyInput);
    const proxyUrl = await proxyConfiguration.newUrl();
    if (!proxyUrl) return undefined;

    const parsed = new URL(proxyUrl);
    return {
        server: `${parsed.protocol}//${parsed.host}`,
        username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
        password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    };
}

async function run(page, input) {
    const {
        keyword,
        results_wanted: resultsWantedRaw = DEFAULT_RESULTS_WANTED,
        max_pages: maxPagesRaw = DEFAULT_MAX_PAGES,
        fetch_release_details: fetchReleaseDetailsInput = false,
        fetch_marketplace_stats: fetchMarketplaceStatsInput = false,
    } = input;

    const resultsWanted = normalizePositiveInt(resultsWantedRaw, DEFAULT_RESULTS_WANTED);
    const maxPages = normalizePositiveInt(maxPagesRaw, DEFAULT_MAX_PAGES);
    const selectedUrl = pickFirstUrl(input);
    const mode = parseDiscogsMode(selectedUrl, keyword);

    let fetchReleaseDetails = mode.mode === 'release' ? true : Boolean(fetchReleaseDetailsInput);
    let fetchMarketplaceStats = Boolean(fetchMarketplaceStatsInput);

    if (mode.mode === 'release' || mode.mode === 'master') {
        await bootstrap(page);
    }

    let candidateIds;
    if (mode.mode === 'release') {
        candidateIds = [mode.releaseId];
    } else if (mode.mode === 'master') {
        candidateIds = await fetchMasterIds(page, mode.masterId, resultsWanted);
    } else {
        candidateIds = await fetchSearchIds(page, mode, resultsWanted, maxPages);
    }

    const uniqueCandidates = [...new Set(candidateIds)].slice(0, resultsWanted);
    if (!uniqueCandidates.length) {
        throw new Error('No releases found for the provided input. Try a different URL or keyword.');
    }

    if (shouldDisableHeavyFetches(uniqueCandidates.length)) {
        if (fetchReleaseDetails) {
            fetchReleaseDetails = false;
            log.warning('Auto-disabled community stats for this large run to keep it within a practical runtime');
        }
        if (fetchMarketplaceStats) {
            fetchMarketplaceStats = false;
            log.warning('Auto-disabled marketplace stats for this large run to keep it within a practical runtime');
        }
    }

    log.info(`Resolved ${uniqueCandidates.length} release IDs using mode: ${mode.mode}`);

    let pushed = 0;
    let metadataMisses = 0;
    let statsMisses = 0;
    let communityMisses = 0;

    for (let index = 0; index < uniqueCandidates.length; index++) {
        const releaseId = uniqueCandidates[index];
        let release;

        try {
            release = await fetchRelease(page, releaseId);
        } catch (error) {
            metadataMisses++;
            log.warning(`Release ${releaseId} metadata failed: ${error.message}`);
            continue;
        }

        if (!release) {
            metadataMisses++;
            log.warning(`Release ${releaseId} was not returned by Discogs`);
            continue;
        }

        let stats = null;
        if (fetchMarketplaceStats) {
            try {
                stats = await fetchShopStats(page, releaseId);
            } catch (error) {
                statsMisses++;
                log.warning(`Release ${releaseId} marketplace stats failed: ${error.message}`);
            }
        }

        let community = null;
        if (fetchReleaseDetails) {
            try {
                community = await fetchCommunity(page, releaseId);
            } catch (error) {
                communityMisses++;
                log.warning(`Release ${releaseId} community stats failed: ${error.message}`);
            }
        }

        const record = mapReleaseRecord({
            modeContext: mode.mode,
            sourceUrl: mode.sourceUrl,
            keyword: mode.keyword,
            release,
            stats,
            community,
        });

        await Dataset.pushData(record);
        pushed++;

        if (pushed % 5 === 0 || index === uniqueCandidates.length - 1) {
            log.info(`Saved ${pushed}/${uniqueCandidates.length}`);
        }
    }

    if (metadataMisses > 0) log.info(`Release metadata was unavailable for ${metadataMisses} releases`);
    if (statsMisses > 0) log.info(`Marketplace stats were unavailable for ${statsMisses} releases`);
    if (communityMisses > 0) log.info(`Community stats were unavailable for ${communityMisses} releases`);

    if (pushed === 0) {
        throw new Error('No records were saved. Adjust the URL filters, keyword, or input settings.');
    }

    log.info(`Done. Saved ${pushed} release records.`);
}

const input = (await Actor.getInput()) ?? {};
let browser;
let exitCode = 0;

try {
    const proxy = await createProxy(input.proxyConfiguration);
    browser = await chromium.launch({ headless: false, channel: 'chrome', proxy });
    const usesUnblocker = (input.proxyConfiguration?.apifyProxyGroups || []).includes('UNBLOCKER');
    const context = await browser.newContext({
        locale: 'en-US',
        viewport: { width: 1366, height: 900 },
        // Unblocker terminates TLS with its own certificate; residential and direct runs keep validation.
        ignoreHTTPSErrors: usesUnblocker,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(NAV_TIMEOUT_MS);
    await run(page, input);
} catch (error) {
    log.exception(error, error.message);
    exitCode = 1;
} finally {
    await browser?.close();
}

await Actor.exit({ exitCode });
