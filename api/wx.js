export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(200).end();

    const icao = String(req.query.icao || '').trim().toUpperCase();
    const type = String(req.query.type || 'both').trim().toLowerCase();

    if (!/^[A-Z0-9]{4}$/.test(icao)) {
        return res.status(400).json({ error: 'Invalid ICAO' });
    }

    const fetchWithTimeout = async (url, ms = 6000) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), ms);
        try {
            const r = await fetch(url, {
                signal: ctrl.signal,
                headers: { 'User-Agent': 'AeroOps-EFB/3.0' }
            });
            clearTimeout(timer);
            if (!r.ok) return null;
            return (await r.text()).trim();
        } catch {
            clearTimeout(timer);
            return null;
        }
    };

    let metar = null;
    let taf = null;

    if (type === 'metar' || type === 'both') {
        const [awcM, noaaM] = await Promise.all([
            fetchWithTimeout(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=raw`),
            fetchWithTimeout(`https://tgftp.nws.noaa.gov/data/observations/metar/stations/${icao}.TXT`)
        ]);
        const rawM = awcM || noaaM;
        if (rawM && rawM.toUpperCase().includes(icao)) {
            const lines = rawM.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            metar = lines[lines.length - 1].replace(/^(METAR|SPECI)\s+/i, '').trim();
        }
    }

    if (type === 'taf' || type === 'both') {
        const [awcT, noaaT] = await Promise.all([
            fetchWithTimeout(`https://aviationweather.gov/api/data/taf?ids=${icao}&format=raw`),
            fetchWithTimeout(`https://tgftp.nws.noaa.gov/data/forecasts/taf/stations/${icao}.TXT`)
        ]);
        const rawT = awcT || noaaT;
        if (rawT && rawT.toUpperCase().includes(icao)) {
            const lines = rawT.split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}$/.test(l));
            const joined = lines.join(' ').replace(/\s+/g, ' ').trim();
            if (/\b\d{4}\/\d{4}\b/.test(joined)) {
                taf = joined;
            }
        }
    }

    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    return res.status(200).json({ icao, metar, taf });
}
