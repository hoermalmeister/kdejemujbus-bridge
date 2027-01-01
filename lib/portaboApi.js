// Vozidla Ústeckého kraje podle pravidel projektu Oběhy (viz dukVehicle.js):
// - DÚK (autobusy a vlaky) z dispečinku TMD, při jeho výpadku z Portaba,
// - MHD Ústí n. L. (DPMÚL, ID 30xxxx) a Teplic (MDT, ID 40xxxx) z Portaba; v TMD nejsou.
// Zdroje nemají názvy zastávek ani cíl, jen čísla uzlů z číselníku.
import { resolveRun } from './dpmlbMatch.js';
import { createLeadPicker, isStaleTrip, readVehicle, tripDurationMs } from './dukVehicle.js';
import { fetchTmdVehicles, tmdStatus } from './tmdApi.js';

const TRAFFIC_URL = 'https://tabule.portabo.cz/api/v1-tabule/cis/GetTraffic/0';
const STATIONS_URL = 'https://tabule.portabo.cz/api/v1-tabule/cis/GetStations';
const CACHE_MS = 5000;
const STATIONS_TTL = 12 * 3600_000;

let cache = { at: 0, data: [], inflight: null };
const railLineNames = new Map();   // 901 → U1; názvy vlakových linek zná jen Portabo
let stations = { at: 0, map: null, inflight: null };

// Číselník zastávek (Node → název); mění se zřídka, držíme ho dlouho
async function getStations() {
    if (stations.map && Date.now() - stations.at < STATIONS_TTL) return stations.map;
    if (stations.inflight) return stations.inflight;
    stations.inflight = (async () => {
        try {
            const response = await fetch(STATIONS_URL, { signal: AbortSignal.timeout(20_000) });
            if (!response.ok) throw new Error(`Portabo stations ${response.status}`);
            const json = await response.json();
            const map = new Map();
            for (const item of json.ItemList || []) if (item.Name && !map.has(item.Node)) map.set(item.Node, item.Name);
            stations = { at: Date.now(), map, inflight: null };
            return map;
        } catch (error) {
            stations.inflight = null;
            if (stations.map) return stations.map;
            throw error;
        }
    })();
    return stations.inflight;
}

async function getTraffic() {
    if (cache.data.length && Date.now() - cache.at < CACHE_MS) return cache.data;
    if (cache.inflight) return cache.inflight;
    cache.inflight = (async () => {
        try {
            const response = await fetch(TRAFFIC_URL, { signal: AbortSignal.timeout(20_000) });
            if (!response.ok) throw new Error(`Portabo ${response.status}`);
            const json = await response.json();
            if (!Array.isArray(json.VehicleList)) throw new Error('Portabo: chybí VehicleList');
            cache = { at: Date.now(), data: json.VehicleList, inflight: null };
            for (const { LineID, CISLineID, qride_linename: name } of cache.data) {
                if (CISLineID === 0 && name) railLineNames.set(String(LineID), name);
            }
            return cache.data;
        } catch (error) {
            cache.inflight = null;
            throw error;
        }
    })();
    return cache.inflight;
}

// Jízdní řád spoje z Pages – jen k ověření, jestli už spoj neskončil
const TIMETABLES_BASE = `${process.env.DPMLB_ROUTES_BASE || 'https://hoermalmeister.github.io/kdejemujbus-bridge'}/timetables`;
const TIMETABLE_TTL_MS = 6 * 3600_000;
const TIMETABLE_RETRY_MS = 10 * 60_000;
const durations = new Map();   // linka_spoj → { until, value: Promise<ms | NaN> }

function tripDuration(key) {
    const known = durations.get(key);
    if (known && known.until > Date.now()) return known.value;
    const entry = { until: Date.now() + TIMETABLE_TTL_MS };
    entry.value = fetch(`${TIMETABLES_BASE}/${key}.json`, { signal: AbortSignal.timeout(5_000) })
        .then(async (response) => {
            if (response.ok) return tripDurationMs(await response.json());
            await response.body?.cancel();
            throw new Error(`Pages ${response.status}`);
        })
        .catch(() => { entry.until = Date.now() + TIMETABLE_RETRY_MS; return NaN; });
    durations.set(key, entry);
    if (durations.size > 500) durations.delete(durations.keys().next().value);
    return entry.value;
}

// Starý spoj z garáže od vozu odpojíme; když jízdní řád neznáme, necháme ho být
async function dropStaleTrip(vehicle) {
    if (vehicle.state === 'running' || !vehicle.spoj || vehicle.departure === null || vehicle.departure > Date.now()) return;
    if (!isStaleTrip(vehicle, await tripDuration(`${vehicle.cis}_${vehicle.spoj}`))) return;
    vehicle.spoj = null;
    vehicle.finalNode = NaN;
}

const isUsti = (id) => id >= 300000 && id < 310000;
const isTeplice = (id) => id >= 400000 && id < 410000;
const FLEETS = { dpmul: isUsti, mdt: isTeplice, duk: (id) => !isUsti(id) && !isTeplice(id) };

let dukSource = null;
export function dukStatus() {
    return { source: dukSource, tmd: tmdStatus() };
}

async function getDukTraffic() {
    try {
        // Názvy vlakových linek dobereme z Portaba na pozadí
        if (!railLineNames.size) getTraffic().catch(() => {});
        const list = await fetchTmdVehicles();
        dukSource = 'TMD';
        return list;
    } catch {
        const list = await getTraffic();
        dukSource = 'Portabo';
        return list;
    }
}

// fleet: 'duk' | 'dpmul' | 'mdt'
export function createUstiRegionVehicles(fleet, calculateBearing) {
    const keep = FLEETS[fleet];
    const pickLeads = createLeadPicker();
    const history = new Map();
    return async function getVehicles() {
        const [list, nodes] = await Promise.all([
            fleet === 'duk' ? getDukTraffic() : getTraffic(),
            getStations().catch(() => null)
        ]);
        const seen = new Set();
        let vehicles = [];
        for (const raw of list) {
            const vehicle = readVehicle(raw);
            if (!vehicle || !keep(vehicle.vehicle) || seen.has(vehicle.vehicle)) continue; // MDT může vůz v odpovědi opakovat
            seen.add(vehicle.vehicle);
            vehicles.push(vehicle);

            // Bez azimutu (0 = neznámý, DPMÚL ho neposílá nikdy) se směr počítá z pohybu
            const { lat, lng } = vehicle;
            const previous = history.get(vehicle.vehicle);
            if (vehicle.heading === null && previous) {
                vehicle.heading = previous.lat !== lat || previous.lng !== lng
                    ? calculateBearing(previous.lat, previous.lng, lat, lng)
                    : previous.heading;
            }
            history.set(vehicle.vehicle, { lat, lng, heading: vehicle.heading });
        }
        if (history.size > 2000) for (const id of history.keys()) if (!seen.has(id)) history.delete(id);

        await Promise.all(vehicles.map(async (vehicle) => {
            await dropStaleTrip(vehicle);
            // U DPMÚL bývá RouteID občas chybné: ověříme ho a jinak spoj dopočítáme z polohy a času
            if (fleet === 'dpmul' && vehicle.cis && vehicle.state === 'running') {
                const run = await resolveRun(vehicle.cis, vehicle.spoj ?? '', vehicle.lat, vehicle.lng, vehicle.delay ?? 0);
                vehicle.spoj = run || null;
            }
        }));
        vehicles = pickLeads(vehicles);

        return vehicles.map(({ fixedAt, departure, stationNode, finalNode, ...vehicle }) => ({
            ...vehicle,
            line: vehicle.train ? railLineNames.get(vehicle.line) || vehicle.line : vehicle.line,
            destination: nodes?.get(finalNode) || null,
            // Před spojem ještě žádnou zastávku spoje neprojel
            stop: vehicle.state === 'running' ? nodes?.get(stationNode) || null : null
        }));
    };
}
