// TMD – dispečink Ústeckého kraje (autobusy a vlaky DÚK), veřejné SOAP rozhraní bez přihlášení.
// Běží jen na HTTP, proto na něj nemůže prohlížeč přímo. MHD Ústí a Teplic v něm není (DUK-Q21).
const TMD_URL = 'http://provoz.kr-ustecky.cz:7500/Open/PublicTransport';
const METHOD = 'GetActualVehicles';
const BODY = `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><${METHOD} xmlns="http://tempuri.org/"/></s:Body></s:Envelope>`;
const TIMEOUT_MS = 8_000;
const BACKOFF_MAX_MS = 300_000;

// Odpověď je plochý seznam prvků s jednoduchými hodnotami, na to XML knihovnu nepotřebujeme
export function parseVehicles(xml) {
    // Jiný výsledek než Success je neúspěšný dotaz, ne prázdný seznam vozidel
    if (!/<(?:\w+:)?Result>\s*Success\s*<\//.test(xml)) throw new Error('TMD nevrátilo Success');
    const vehicles = [];
    for (const [, member] of xml.matchAll(/<(?:\w+:)?PTVehicles\.Member>([\s\S]*?)<\/(?:\w+:)?PTVehicles\.Member>/g)) {
        const vehicle = {};
        for (const [, name, value] of member.matchAll(/<(?:\w+:)?(\w+)>([^<]*)<\//g)) vehicle[name] = value.trim();
        vehicles.push(vehicle);
    }
    return vehicles;
}

let failures = 0;
let retryAt = 0;
const status = { lastOkAt: null, lastError: null, vehicles: 0 };

export function tmdStatus() {
    return { ...status, failures, retryAt: retryAt > Date.now() ? new Date(retryAt).toISOString() : null };
}

// Po neúspěchu zdroj chvíli vynecháme (30 s, 60 s … nejvýš 5 min), ať na něj mapa nečeká pokaždé
export async function fetchTmdVehicles() {
    if (Date.now() < retryAt) throw new Error(`TMD vynecháno po chybě: ${status.lastError}`);
    try {
        const response = await fetch(TMD_URL, {
            method: 'POST',
            headers: {
                'content-type': 'text/xml; charset=utf-8',
                'soapaction': `"http://tempuri.org/IPublicTransport/${METHOD}"`
            },
            body: BODY,
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (!response.ok) throw new Error(`TMD ${response.status}`);
        const vehicles = parseVehicles(await response.text());
        failures = 0;
        retryAt = 0;
        Object.assign(status, { lastOkAt: new Date().toISOString(), lastError: null, vehicles: vehicles.length });
        return vehicles;
    } catch (error) {
        failures++;
        retryAt = Date.now() + Math.min(30_000 * 2 ** (failures - 1), BACKOFF_MAX_MS);
        status.lastError = error.cause?.code ? `${error.message} (${error.cause.code})` : error.message;
        console.warn('TMD (DÚK):', status.lastError);
        throw error;
    }
}
