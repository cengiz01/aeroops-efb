export default async function handler(req, res) {
    // İsteğe bağlı CORS kısıtlaması: Vercel Environment Variables içine
    // ALLOWED_ORIGINS="https://siteadin.vercel.app,https://domainin.com" eklersen
    // yalnızca o domainlerden gelen tarayıcı isteklerine izin verir.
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
        // Varsayılan: aynı host veya Vercel önizleme domainine izin ver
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
    const type = String(req.query.type || 'both').trim().toLowerCase();

    if (!/^[A-Z0-9]{4}$/.test(icao)) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(400).json({ error: 'Invalid ICAO' });
    }
    if (!['metar', 'taf', 'both'].includes(type)) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(400).json({ error: 'Invalid type' });
    }

    const fetchWithTimeout = async (url, ms = 6000) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), ms);
        try {
            const r = await fetch(url, {
                signal: ctrl.signal,
                headers: {
                    'User-Agent': 'AeroOps-EFB/4.0',
                    'Accept': 'text/plain,*/*;q=0.8'
                }
            });
            clearTimeout(timer);
            if (!r.ok) return null;
            const txt = (await r.text()).trim();
            if (!txt || txt.startsWith('<') || /<!DOCTYPE/i.test(txt)) return null;
            return txt;
        } catch {
            clearTimeout(timer);
            return null;
        }
    };

    const extractMetar = (raw, code) => {
        if (!raw) return null;
        const lines = raw
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(l => l && !/^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}$/.test(l));
        const matchLine = [...lines].reverse().find(l => l.toUpperCase().includes(code));
        if (!matchLine) return null;
        const clean = matchLine.replace(/^(METAR|SPECI)\s+/i, '').trim();
        return clean.toUpperCase().includes(code) ? clean : null;
    };

    const extractTaf = (raw, code) => {
        if (!raw) return null;
        const lines = raw
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(l => l && !/^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}$/.test(l));
        const joined = lines.join(' ').replace(/\s+/g, ' ').trim();
        if (!joined.toUpperCase().includes(code)) return null;
        return /\b\d{4}\/\d{4}\b/.test(joined) ? joined : null;
    };

    let metar = null;
    let taf = null;

    const tasks = [];

    if (type === 'metar' || type === 'both') {
        tasks.push((async () => {
            const [awcM, noaaM] = await Promise.all([
                fetchWithTimeout(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=raw`),
                fetchWithTimeout(`https://tgftp.nws.noaa.gov/data/observations/metar/stations/${icao}.TXT`)
            ]);
            metar = extractMetar(awcM, icao) || extractMetar(noaaM, icao);
        })());
    }

    if (type === 'taf' || type === 'both') {
        tasks.push((async () => {
            const [awcT, noaaT] = await Promise.all([
                fetchWithTimeout(`https://aviationweather.gov/api/data/taf?ids=${icao}&format=raw`),
                fetchWithTimeout(`https://tgftp.nws.noaa.gov/data/forecasts/taf/stations/${icao}.TXT`)
            ]);
            taf = extractTaf(awcT, icao) || extractTaf(noaaT, icao);
        })());
    }

    await Promise.all(tasks);

    // Boş cevabı CDN'de önbellekleme; yalnızca veri geldiyse 60 sn önbellekle
    if (metar || taf) {
        res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
    } else {
        res.setHeader('Cache-Control', 'no-store');
    }

    return res.status(200).json({ icao, metar, taf });
}
