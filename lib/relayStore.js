// Data, která za můstek stahuje telefon (relay/dpkv-relay.mjs), protože zdroj nepouští
// spojení z datacenter. Držíme jen poslední odpověď každého zdroje, v paměti.
const ALLOWED = new Set(['dpmj-vehicles', 'dpmj-stops']);
const store = new Map();

export function putRelayed(source, data) {
    if (!ALLOWED.has(source)) throw new Error(`Neznámý zdroj ${source}`);
    if (!data || typeof data !== 'object') throw new Error('Chybí data');
    store.set(source, { at: Date.now(), data });
}

export function getRelayed(source, maxAgeMs) {
    const entry = store.get(source);
    return entry && Date.now() - entry.at <= maxAgeMs ? entry.data : null;
}

export function relayStatus() {
    return Object.fromEntries([...store].map(([source, entry]) => [source, { ageS: Math.round((Date.now() - entry.at) / 1000) }]));
}

// Přímé stažení s krátkým limitem; když zdroj neodpovídá, na 5 min ho přeskočíme a bereme
// data z telefonu (nejvýš maxAgeMs stará)
const directDownUntil = new Map();
export async function fetchJsonViaRelay(url, source, maxAgeMs) {
    if ((directDownUntil.get(source) || 0) < Date.now()) {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            if (data?.error) throw new Error(data.error.message || String(data.error.code));
            return data;
        } catch (error) {
            directDownUntil.set(source, Date.now() + 5 * 60_000);
            console.warn(`${source}: přímo nedostupné (${error.message}), beru data z telefonu`);
        }
    }
    const relayed = getRelayed(source, maxAgeMs);
    if (!relayed) throw new Error(`${source}: zdroj nedostupný a z telefonu nepřišla čerstvá data`);
    return relayed;
}
