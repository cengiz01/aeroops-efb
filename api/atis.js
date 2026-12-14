// Vercel Serverless Function: /api/atis?icao=LTBJ
// 1) ABD (FAA) meydanları için resmi ve anahtarsız datis.clowd.io API'sini kullanır.
// 2) Türkiye, Avrupa ve dünya meydanları için canlı ACARS D-ATIS kaynağı ATIS.guru'dan çeker.
// Aktif iniş/kalkış pistlerini ve güncellik (tazelik) bilgisini otomatik ayrıştırır.

const FRESH_MAX_MINUTES = 180; // 3 saatten eski ACARS D-ATIS aktif pist önerisini ezmesin

function decodeHtmlEntities(str) {
    return String(str || '')
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;|&#39;/g, "'")
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function normalizeRwy(tok) {
    const m = String(tok || '').trim().toUpperCase().match(/^0?([1-9]|[12][0-9]|3[0-6])([LRC])?$/);
    if (!m) return null;
    return `${m[1].padStart(2, '0')}${m[2] || ''}`;
}

function extractRunwaysFromText(segment) {
    const found = new Set();

    // 1) Standart RWY / RWYS / RY / RUNWAY kalıpları
    const rwyRe = /\b(?:RWYS?|RYS?|RUNWAYS?)\s+([0-3]?[0-9][LRC]?(?:\s*(?:,|\/|AND|&)\s*[0-3]?[0-9][LRC]?)*)/gi;
    let m;
    while ((m = rwyRe.exec(segment)) !== null) {
        const parts = m[1].split(/\s*(?:,|\/|AND|&)\s*/i);
        for (const p of parts) {
            const norm = normalizeRwy(p);
            if (norm) found.add(norm);
        }
    }

    // 2) Avrupa / Türkiye D-ATIS yaklaşma kalıpları: "EXP ILS Z APCH 16R", "EXP RNP APCH 34L", "APCH 18"
    const apchRe = /\b(?:APCH|APCHS|APPROACH|LANDING|LDG|DEPARTURE|DEP)\s+(?:RWY\s+)?([0-3]?[0-9][LRC]?)(?:\s*(?:,|AND|&)\s*([0-3]?[0-9][LRC]?))?\b/gi;
    while ((m = apchRe.exec(segment)) !== null) {
        const a = normalizeRwy(m[1]);
        const b = normalizeRwy(m[2]);
        if (a) found.add(a);
        if (b) found.add(b);
    }

    return Array.from(found);
}

function parseActiveRunwaysFromDatis(items) {
    const arrSet = new Set();
    const depSet = new Set();

    const ignoreClauseRe = /\b(CLSD|CLOSED|OTS|U\/S|UNSERVICEABLE|NOT AVBL|PAPI|SFL|MALSR|ALSF|REIL|EDGE LGT|RVR|TWY|TAXIWAY|CLOSED TO|COND REP|RWYCC)\b/i;
    const arrCueRe = /\b(LDG|LANDING|ARR|ARRIV|APCH|APCHS|APPROACH|VISUAL APCH|ILS|RNAV|RNP|INST APCH)\b/i;
    const depCueRe = /\b(DEP|DEPG|DEPART|DEPARTING|DEPARTURE|DEPARTURES|TKOF|TAKEOFF)\b/i;

    for (const item of items) {
        if (item.isFresh === false) continue;
        const text = String(item.datis || '');
        const itemType = String(item.type || 'combined').toLowerCase();
        // Nokta, noktalı virgül veya satır sonuna göre böl
        const clauses = text.split(/[.;\n]+/);

        for (const rawClause of clauses) {
            const clause = rawClause.trim();
            if (!clause) continue;
            if (ignoreClauseRe.test(clause)) continue;

            const rwys = extractRunwaysFromText(clause);
            if (!rwys.length) continue;

            const hasArrCue = arrCueRe.test(clause);
            const hasDepCue = depCueRe.test(clause);

            if (itemType === 'arr' && !hasDepCue) {
                rwys.forEach(r => arrSet.add(r));
            } else if (itemType === 'dep' && !hasArrCue) {
                rwys.forEach(r => depSet.add(r));
            } else if (hasArrCue && !hasDepCue) {
                rwys.forEach(r => arrSet.add(r));
            } else if (hasDepCue && !hasArrCue) {
                rwys.forEach(r => depSet.add(r));
            } else {
                rwys.forEach(r => {
                    arrSet.add(r);
                    depSet.add(r);
                });
            }
        }
    }

    const activeSet = new Set([...arrSet, ...depSet]);
    return {
        arrRunways: Array.from(arrSet).sort(),
        depRunways: Array.from(depSet).sort(),
        activeRunways: Array.from(activeSet).sort()
    };
}

function extractTimeUtc(datisText) {
    const m = String(datisText || '').match(/\b(\d{4})Z\b/);
    return m ? `${m[1].slice(0, 2)}:${m[1].slice(2)}Z` : null;
}

function extractInfoLetter(datisText) {
    const m = String(datisText || '').match(/\bATIS(?:\s+INFO)?\s+([A-Z])\b/i);
    return m ? m[1].toUpperCase() : null;
}

async function fetchFaaDatis(icao) {
    const upstream = await fetch(`https://datis.clowd.io/api/${encodeURIComponent(icao)}`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(5500)
    });
    if (!upstream.ok) return null;

    const raw = await upstream.json().catch(() => null);
    const list = Array.isArray(raw) ? raw : [];
    const items = list
        .filter(x => x && typeof x.datis === 'string' && x.datis.trim().length > 0)
        .map(x => ({
            type: String(x.type || 'combined').toLowerCase(),
            code: x.code ? String(x.code).toUpperCase() : extractInfoLetter(x.datis),
            timeUtc: extractTimeUtc(x.datis),
            updatedAt: null,
            ageMinutes: null,
            isFresh: true,
            datis: x.datis.trim()
        }));

    if (!items.length) return null;
    return { source: 'faa-datis', items };
}

async function fetchAtisGuru(icao) {
    const url = `https://atis.guru/atis/${encodeURIComponent(icao)}`;
    const upstream = await fetch(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; AeroOpsEFB/4.0; +https://aeroops-efb.vercel.app)',
            'Accept': 'text/html,application/xhtml+xml'
        },
        signal: AbortSignal.timeout(7000)
    });
    if (!upstream.ok) return null;

    const html = await upstream.text();
    const cardRe = /<div class="card-body">\s*<h5[^>]*class="card-title"[^>]*>([\s\S]*?)<\/h5>(?:\s*<h6[^>]*class="card-subtitle[^"]*"[^>]*>([\s\S]*?)<\/h6>)?\s*<div class="atis">([\s\S]*?)<\/div>/gi;

    const nowMs = Date.now();
    const items = [];
    let match;

    while ((match = cardRe.exec(html)) !== null) {
        const title = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, '')).trim();
        const titleUpper = title.toUpperCase();
        // METAR ve TAF kartlarını atla, yalnızca ATIS kartlarını al
        if (!titleUpper.includes('ATIS')) continue;

        const subtitle = match[2] ? decodeHtmlEntities(match[2].replace(/<[^>]+>/g, '')).trim() : '';
        const body = decodeHtmlEntities(match[3].replace(/<[^>]+>/g, '')).trim();
        if (!body) continue;

        let type = 'combined';
        if (titleUpper.includes('ARRIVAL') || titleUpper.includes('ARR')) type = 'arr';
        else if (titleUpper.includes('DEPARTURE') || titleUpper.includes('DEP')) type = 'dep';

        let updatedAt = null;
        let ageMinutes = null;
        let isFresh = true;
        const tsMatch = subtitle.match(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s*UTC/i);
        if (tsMatch) {
            const parsedMs = Date.parse(`${tsMatch[1]}T${tsMatch[2]}:00Z`);
            if (!isNaN(parsedMs)) {
                updatedAt = new Date(parsedMs).toISOString();
                ageMinutes = Math.max(0, Math.round((nowMs - parsedMs) / 60000));
                isFresh = ageMinutes <= FRESH_MAX_MINUTES;
            }
        }

        items.push({
            type,
            code: extractInfoLetter(body),
            timeUtc: extractTimeUtc(body) || (tsMatch ? `${tsMatch[2]}Z` : null),
            updatedAt,
            ageMinutes,
            isFresh,
            datis: body
        });
    }

    if (!items.length) return null;
    return { source: 'atis-guru-acars', items };
}

export default async function handler(req, res) {
    const origin = req.headers.origin || '';
    const allowedEnv = (process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

    if (allowedEnv.length > 0) {
        if (origin && allowedEnv.includes(origin)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
        }
    } else if (origin) {
        const host = req.headers.host || '';
        if (origin === `https://${host}` || origin === `http://${host}`) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
        }
    }

    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET, OPTIONS');
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const icao = String(req.query.icao || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(icao)) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(400).json({ error: 'Invalid ICAO' });
    }

    const externalUrl = `https://atis.guru/atis/${encodeURIComponent(icao)}`;

    try {
        // ABD meydanları (K..., P..., T...) için önce resmi FAA D-ATIS dene, yoksa ATIS.guru'ya geç
        let result = null;
        if (/^[KPT]/.test(icao)) {
            result = await fetchFaaDatis(icao).catch(() => null);
        }
        if (!result) {
            result = await fetchAtisGuru(icao).catch(() => null);
        }
        if (!result && !/^[KPT]/.test(icao)) {
            result = await fetchFaaDatis(icao).catch(() => null);
        }

        if (!result || !result.items.length) {
            res.setHeader('Cache-Control', 'public, s-maxage=180, stale-while-revalidate=300');
            return res.status(200).json({
                available: false,
                icao,
                source: 'none',
                externalUrl,
                items: [],
                arrRunways: [],
                depRunways: [],
                activeRunways: []
            });
        }

        const { arrRunways, depRunways, activeRunways } = parseActiveRunwaysFromDatis(result.items);
        const hasFresh = result.items.some(i => i.isFresh !== false);

        res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300');
        return res.status(200).json({
            available: true,
            isFresh: hasFresh,
            icao,
            source: result.source,
            fetchedAt: new Date().toISOString(),
            externalUrl,
            items: result.items,
            arrRunways,
            depRunways,
            activeRunways
        });
    } catch (err) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(502).json({
            available: false,
            icao,
            externalUrl,
            error: err?.message || 'D-ATIS verisi alınırken hata oluştu.'
        });
    }
}
