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

    // İlk geçerli yanıt veren kaynağı anında döndür ve yavaş olanı iptal et (Promise.any)
    const fetchFirstValid = (urls, extractor, timeoutMs = 6000) => {
        const controllers = [];
        const promises = urls.map(url => new Promise(async (resolve, reject) => {
            const ctrl = new AbortController();
            controllers.push(ctrl);
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
                const r = await fetch(url, {
                    signal: ctrl.signal,
                    headers: {
                        'User-Agent': 'AeroOps-EFB/4.0',
                        'Accept': 'text/plain,*/*;q=0.8'
                    }
                });
                clearTimeout(timer);
                if (!r.ok) return reject(new Error(`HTTP_${r.status}`));
                const txt = (await r.text()).trim();
                if (!txt || txt.startsWith('<') || /<!DOCTYPE/i.test(txt)) {
                    return reject(new Error('INVALID_BODY'));
                }
                const extracted = extractor(txt);
                if (extracted) return resolve(extracted);
                return reject(new Error('EMPTY'));
            } catch (err) {
                clearTimeout(timer);
                return reject(err);
            }
        }));

        return Promise.any(promises)
            .then(val => {
                controllers.forEach(c => { try { c.abort(); } catch {} });
                return val;
            })
            .catch(() => null);
    };

    const extractMetar = (raw) => {
        if (!raw) return null;
        const lines = raw
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(l => l && !/^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}$/.test(l));
        const matchLine = [...lines].reverse().find(l => l.toUpperCase().includes(icao));
        if (!matchLine) return null;
        const clean = matchLine.replace(/^(METAR|SPECI)\s+/i, '').trim();
        return clean.toUpperCase().includes(icao) ? clean : null;
    };

    const extractTaf = (raw) => {
        if (!raw) return null;
        const lines = raw
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(l => l && !/^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}$/.test(l));
        let joined = lines.join(' ').replace(/\s+/g, ' ').trim();
        // Çift "TAF TAF" / "TAF AMD TAF AMD" öneklerini temizle
        joined = joined.replace(/^(?:TAF(?:\s+(?:AMD|COR))?\s+)+/i, (m) => {
            if (/\bAMD\b/i.test(m)) return 'TAF AMD ';
            if (/\bCOR\b/i.test(m)) return 'TAF COR ';
            return 'TAF ';
        });
        if (!joined.toUpperCase().includes(icao)) return null;
        return /\b\d{4}\/\d{4}\b/.test(joined) ? joined : null;
    };

    let metar = null;
    let taf = null;

    const tasks = [];

    if (type === 'metar' || type === 'both') {
        tasks.push((async () => {
            metar = await fetchFirstValid([
                `https://metar.vatsim.net/metar.php?id=${icao}`,
                `https://aviationweather.gov/api/data/metar?ids=${icao}&format=raw`,
                `https://tgftp.nws.noaa.gov/data/observations/metar/stations/${icao}.TXT`
            ], extractMetar, 7500);
        })());
    }

    if (type === 'taf' || type === 'both') {
        tasks.push((async () => {
            taf = await fetchFirstValid([
                `https://aviationweather.gov/api/data/taf?ids=${icao}&format=raw`,
                `https://tgftp.nws.noaa.gov/data/forecasts/taf/stations/${icao}.TXT`
            ], extractTaf, 7500);
        })());
    }

    await Promise.all(tasks);

    if (metar || taf) {
        res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300');
    } else {
        res.setHeader('Cache-Control', 'no-store');
    }

    return res.status(200).json({ icao, metar, taf });
}
