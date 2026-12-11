import { expect, test } from 'vitest';

import { buildSearchUrl, extractCommunity, mapReleaseRecord, parseDiscogsMode } from '../src/discogs.js';

test('parses supported Discogs URL modes', () => {
    expect(parseDiscogsMode('https://www.discogs.com/release/249504')).toMatchObject({
        mode: 'release',
        releaseId: 249504,
    });
    expect(parseDiscogsMode('https://www.discogs.com/master/24471')).toMatchObject({
        mode: 'master',
        masterId: 24471,
    });
    expect(parseDiscogsMode('https://www.discogs.com/sell/list?master_id=24471')).toMatchObject({
        mode: 'master',
        masterId: 24471,
    });
    expect(parseDiscogsMode('https://www.discogs.com/sell/list?artist=Depeche+Mode&year=1987')).toMatchObject({
        mode: 'url_search',
        filters: { artist: 'Depeche Mode', year: '1987' },
    });
    expect(parseDiscogsMode('https://www.discogs.com/search?q=nirvana&type=release')).toMatchObject({
        mode: 'keyword',
        keyword: 'nirvana',
    });
    expect(parseDiscogsMode(undefined, 'nirvana')).toMatchObject({ mode: 'keyword', keyword: 'nirvana' });
});

test('rejects non-Discogs domains', () => {
    expect(() => parseDiscogsMode('https://evildiscogs.com/release/1')).toThrow('Unsupported URL domain');
});

test('builds a web search URL with pagination and filters', () => {
    const keywordUrl = new URL(buildSearchUrl({ mode: 'keyword', keyword: 'nirvana' }, 2, 50));
    expect(keywordUrl.pathname).toBe('/search');
    expect(keywordUrl.searchParams.get('q')).toBe('nirvana');
    expect(keywordUrl.searchParams.get('type')).toBe('release');
    expect(keywordUrl.searchParams.get('limit')).toBe('50');
    expect(keywordUrl.searchParams.get('page')).toBe('2');

    const filterUrl = new URL(
        buildSearchUrl({ mode: 'url_search', filters: { artist: 'Depeche Mode', year: '1987' } }, 1),
    );
    expect(filterUrl.searchParams.get('artist')).toBe('Depeche Mode');
    expect(filterUrl.searchParams.get('year')).toBe('1987');
});

test('extracts community counts from release page text', () => {
    const community = extractCommunity(
        'For Sale Shop 118 Vinyl Statistics Have: 4,203 Want: 596 Avg Rating: 3.88 / 5 Ratings: 252 Last Sold',
    );
    expect(community).toEqual({
        have: 4203,
        want: 596,
        ratingAverage: 3.88,
        ratingCount: 252,
    });
});

test('maps GraphQL release data to the existing dataset contract', () => {
    const release = {
        discogsId: 1,
        title: 'Sample Release',
        released: '1987-07-27',
        country: 'UK',
        genres: ['Electronic'],
        styles: ['Synth-pop'],
        primaryArtists: [{ displayName: 'Sample Artist' }],
        labels: [{ catalogNumber: 'CAT-1', label: { name: 'Sample Label' } }],
        formats: [{ name: 'Vinyl', description: ['7"', '45 RPM'], quantity: '1', text: 'Single' }],
        images: {
            edges: [
                {
                    node: {
                        tiny: { sourceUrl: 'https://img/thumb.jpg' },
                        fullsize: { sourceUrl: 'https://img/full.jpg' },
                    },
                },
            ],
        },
        masterRelease: { discogsId: 2 },
        blockedFromSale: false,
        dataQuality: 'CORRECT',
        siteUrl: '/release/1-Sample-Release',
    };
    const record = mapReleaseRecord({
        modeContext: 'release',
        sourceUrl: 'https://www.discogs.com/release/1',
        keyword: undefined,
        release,
        stats: { listingsCount: 12, priceRangeMin: 3.5, currency: 'USD' },
        community: { have: 4203, want: 596, ratingAverage: 3.88, ratingCount: 252 },
    });

    expect(record).toMatchObject({
        query_mode: 'release',
        release_id: 1,
        master_id: 2,
        title: 'Sample Release',
        artists: ['Sample Artist'],
        labels: ['Sample Label'],
        catno: 'CAT-1',
        year: 1987,
        released: '1987-07-27',
        formats: ['Vinyl - 7", 45 RPM - Single'],
        format_quantity: 1,
        num_for_sale: 12,
        lowest_price_value: 3.5,
        lowest_price_currency: 'USD',
        blocked_from_sale: false,
        community_have: 4203,
        community_want: 596,
        data_quality: 'Correct',
        discogs_url: 'https://www.discogs.com/release/1-Sample-Release',
        thumb: 'https://img/thumb.jpg',
        cover_image: 'https://img/full.jpg',
    });

    const withoutOptionalData = mapReleaseRecord({
        modeContext: 'keyword',
        sourceUrl: undefined,
        keyword: 'nirvana',
        release,
    });
    expect(withoutOptionalData.num_for_sale).toBeUndefined();
    expect(withoutOptionalData.community_have).toBeUndefined();
    expect(withoutOptionalData.lowest_price_value).toBeUndefined();

    const noListings = mapReleaseRecord({
        modeContext: 'release',
        sourceUrl: undefined,
        keyword: undefined,
        release,
        stats: { listingsCount: 0, priceRangeMin: 0, currency: 'USD' },
    });
    expect(noListings.num_for_sale).toBe(0);
    expect(noListings.lowest_price_value).toBeUndefined();
    expect(noListings.lowest_price_currency).toBeUndefined();
});
