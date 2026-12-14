// Vercel Serverless Function: /api/notam?icao=LTBJ
// Autorouter.aero (Eurocontrol EAD / INO) üzerinden canlı NOTAM verisi çeker
// ve kapalı pist (RWY ... CLSD) tespiti yapar.
//
// Gerekli Vercel Environment Variables:
//   AUTOROUTER_CLIENT_ID      -> Autorouter hesap e-posta adresin
//   AUTOROUTER_CLIENT_SECRET  -> Autorouter hesap şifren

let cachedToken = null;
let tokenExpiresAt = 0;

async function getAccessToken(clientId, clientSecret, forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedToken && now < tokenExpiresAt - 60_000) {
        return cachedToken;
    }

    const body = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret
    });

    const resp = await fetch('https://api.autorouter.aero/v1.0/oauth2/token', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': 'application/json'
        },
        body: body.toString(),
        signal: AbortSignal.timeout(8000)
    });

    if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`Autorouter OAuth2 error (${resp.status}): ${errText.slice(0, 160)}`);
    }

    const data = await resp.json();
    if (!data || !data.access_token) {
        throw new Error('Autorouter OAuth2 token alınamadı.');
    }

    cachedToken = data.access_token;
    const ttlSec = Number(data.expires_in) || 3600;
    tokenExpiresAt = now + ttlSec * 1000;
    return cachedToken;
}

function classifyNotam(row) {
    const c23 = String(row.code23 || '').toUpperCase();
    const c45 = String(row.code45 || '').toUpperCase();
    const text = String(row.iteme || '').toUpperCase();

    let category = 'other';
    if (
        /^M[RXATSDOP]/.test(c23) ||
        /\b(RWY|RUNWAY|TWY|TAXIWAY|APRON|STAND|STOPWAY|RESA)\b/.test(text)
    ) {
        category = 'runway';
    } else if (
        /^[IN]/.test(c23) ||
        /\b(ILS|LOC|GP|VOR|DME|NDB|PAPI|RVR|RNAV|RNP|SID|STAR|ATIS|TWR|APP|FREQ|RADAR)\b/.test(text)
    ) {
        category = 'nav';
    } else if (
        /^[RWA]/.test(c23) ||
        /\b(TMA|CTR|CTA|FIR|RESTRICTED|PROHIBITED|DANGER|DRONE|UAS|OBST|CRANE|PARACHUTE|MIL)\b/.test(text)
    ) {
        category = 'airspace';
    }

    const criticalQ45 = new Set(['LC', 'AS', 'AU', 'AW', 'LT', 'HW', 'LI', 'LR', 'LP']);
    const isCritical =
        criticalQ45.has(c45) ||
        /\b(CLSD|CLOSED|U\/S|UNSERVICEABLE|OUT OF SERVICE|NOT AVBL|SUSPENDED|WIP)\b/.test(text);

    return { category, isCritical };
}

function normalizeRwyToken(tok) {
    const m = String(tok || '').toUpperCase().match(/^0?([1-9]|[12][0-9]|3[0-6])([LRC])?$/);
    if (!m) return null;
    const num = m[1].padStart(2, '0');
    return `${num}${m[2] || ''}`;
}

function extractClosedRunwaysFromRow(row, nowSec) {
    const closed = new Set();
    const start = Number(row.startvalidity) || 0;
    const end = Number(row.endvalidity) || 0;
    // Yalnızca şu an yürürlükte olan NOTAM'ları kapalı pist olarak işaretle
    if (start > nowSec || (end > 0 && end < nowSec)) return closed;

    const c23 = String(row.code23 || '').toUpperCase();
    const c45 = String(row.code45 || '').toUpperCase();
    const text = String(row.iteme || '').toUpperCase().replace(/\s+/g, ' ').trim();

    const isQRunwayClosed = (c23 === 'MR' && c45 === 'LC');
    const hasRunwayClosedText = /\bRWY\b[^.;]{0,60}\b(CLSD|CLOSED)\b/.test(text);

    if (!isQRunwayClosed && !hasRunwayClosedText) return closed;

    // Sadece ışık/ILS/PAPI/omuz/taksi yolu bağlantısı arızalıysa pistin tamamını kapalı sayma
    if (
        !isQRunwayClosed &&
        /\b(EDGE LGT|CL LGT|THR LGT|PAPI|ILS|LOC|GP|RVR|SHOULDER|TURN PAD|RAPID EXIT|EXIT TWY)\b/.test(text) &&
        !/\bRWY\s+[0-3]?[0-9][LRC]?(?:\/[0-3]?[0-9][LRC]?)?\s+(?:IS\s+)?(CLSD|CLOSED)\b/.test(text)
    ) {
        return closed;
    }

    const rwyRegex = /\bRWY\s+([0-3]?[0-9][LRC]?)(?:\s*\/\s*([0-3]?[0-9][LRC]?))?/g;
    let match;
    while ((match = rwyRegex.exec(text)) !== null) {
        const a = normalizeRwyToken(match[1]);
        const b = normalizeRwyToken(match[2]);
        if (a) closed.add(a);
        if (b) closed.add(b);
    }

    return closed;
}

function formatNotamId(row) {
    const series = String(row.series || '').toUpperCase();
    const num = row.number != null ? String(row.number).padStart(4, '0') : '';
    const yr = row.year != null ? String(row.year).padStart(2, '0') : '';
    if (series && num && yr) return `${series}${num}/${yr}`;
    return row.id ? `#${row.id}` : 'NOTAM';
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

    const clientId = (process.env.AUTOROUTER_CLIENT_ID || process.env.AUTOROUTER_EMAIL || '').trim();
    const clientSecret = (process.env.AUTOROUTER_CLIENT_SECRET || process.env.AUTOROUTER_PASSWORD || '').trim();

    if (!clientId || !clientSecret) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(503).json({
            configured: false,
            icao,
            error: 'NOTAM API anahtarları henüz Vercel Environment Variables içine eklenmedi.'
        });
    }

    try {
        const nowSec = Math.floor(Date.now() / 1000);
        const queryUrl = `https://api.autorouter.aero/v1.0/notam?itemas=${encodeURIComponent(JSON.stringify([icao]))}&offset=0&limit=100`;

        let token = await getAccessToken(clientId, clientSecret, false);
        let upstream = await fetch(queryUrl, {
            headers: {
                'Authorization': `Bearer ${token}`,
                'Accept': 'application/json'
            },
            signal: AbortSignal.timeout(10000)
        });

        // Token süresi dolmuşsa (401/403) bir kez yenile ve tekrar dene
        if (upstream.status === 401 || upstream.status === 403) {
            token = await getAccessToken(clientId, clientSecret, true);
            upstream = await fetch(queryUrl, {
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/json'
                },
                signal: AbortSignal.timeout(10000)
            });
        }

        if (!upstream.ok) {
            const errTxt = await upstream.text().catch(() => '');
            res.setHeader('Cache-Control', 'no-store');
            return res.status(502).json({
                configured: true,
                icao,
                error: `Autorouter NOTAM servisi yanıt vermedi (${upstream.status}).`,
                detail: errTxt.slice(0, 140)
            });
        }

        const payload = await upstream.json();
        const rows = Array.isArray(payload?.rows) ? payload.rows : [];

        const closedRunwaysSet = new Set();
        const catRank = { runway: 0, nav: 1, airspace: 2, other: 3 };

        const notams = rows
            .filter(r => !r.suppressed)
            .filter(r => !r.endvalidity || Number(r.endvalidity) >= nowSec - 60)
            .map(r => {
                const { category, isCritical } = classifyNotam(r);
                const rowClosed = extractClosedRunwaysFromRow(r, nowSec);
                rowClosed.forEach(rw => closedRunwaysSet.add(rw));

                const startSec = Number(r.startvalidity) || null;
                const endSec = Number(r.endvalidity) || null;
                const isActiveNow = (!startSec || startSec <= nowSec) && (!endSec || endSec >= nowSec);
                const isPerm = Boolean(r.estimation === 'PERM' || (endSec && endSec > nowSec + 86400 * 365 * 5));

                return {
                    id: formatNotamId(r),
                    qcode: `${String(r.code23 || '').toUpperCase()}${String(r.code45 || '').toUpperCase()}` || null,
                    category,
                    isCritical,
                    isActiveNow,
                    isPerm,
                    closedRunways: Array.from(rowClosed),
                    start: startSec ? new Date(startSec * 1000).toISOString() : null,
                    end: endSec ? new Date(endSec * 1000).toISOString() : null,
                    schedule: r.itemd ? String(r.itemd).trim() : null,
                    text: String(r.iteme || '').trim(),
                    lower: r.lower != null ? r.lower : null,
                    upper: r.upper != null ? r.upper : null
                };
            })
            .filter(n => n.text.length > 0)
            .sort((a, b) => {
                if (a.isCritical !== b.isCritical) return a.isCritical ? -1 : 1;
                if (a.isActiveNow !== b.isActiveNow) return a.isActiveNow ? -1 : 1;
                if (catRank[a.category] !== catRank[b.category]) return catRank[a.category] - catRank[b.category];
                return String(b.start || '').localeCompare(String(a.start || ''));
            });

        const criticalCount = notams.filter(n => n.isCritical).length;

        res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
        return res.status(200).json({
            configured: true,
            icao,
            source: 'autorouter-ead',
            fetchedAt: new Date().toISOString(),
            count: notams.length,
            criticalCount,
            closedRunways: Array.from(closedRunwaysSet).sort(),
            notams
        });
    } catch (err) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(502).json({
            configured: true,
            icao,
            error: err?.message || 'NOTAM verisi alınırken beklenmeyen bir hata oluştu.'
        });
    }
}
