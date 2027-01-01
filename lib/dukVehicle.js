// Společná pravidla pro vozidla z dispečinku DÚK (TMD) i z Portaba – oba zdroje posílají
// stejná pole. Pravidla vycházejí z projektu Oběhy (sap1k/obehy, docs/sources/duk.md),
// v závorkách jsou tamní čísla zvláštností.

const MAX_SKEW_MS = 20 * 60_000;      // polohu starší (nebo z budoucnosti) o víc než 20 min nepoužijeme
const STALE_MS = 5 * 60_000;          // od 5 min polohu označíme jako starou
const OFFSET_TOLERANCE_MS = 5 * 60_000;
const YEAR_1971 = Date.UTC(1971, 0, 1);
const LEAD_SILENT_MS = 120_000;       // jak dlouho smí vedoucí vůz spoje mlčet, než ho nahradí druhý

const number = (value) => (value === null || value === undefined || value === '' ? NaN : Number(value));

// Čas s posunem → ms; rok 1970 znamená „není" (DUK-Q2), čas bez posunu nebereme
function instant(text) {
    const match = /(Z|[+-]\d{2}:\d{2})$/.exec(text || '');
    if (!match) return null;
    const ms = Date.parse(text);
    return Number.isFinite(ms) && ms >= YEAR_1971 ? ms : null;
}

// Některé jednotky (Teplice, vlaky 206xx) započítají časový posun do GPSPositionDT dvakrát:
// čas je pak proti LastActivityDT napřed přesně o svůj posun, a ten odečteme (DUK-Q1)
export function fixTime(gpsText, activityText) {
    const gps = instant(gpsText);
    if (gps === null) return null;
    const activity = instant(activityText);
    const offset = /\+(\d{2}):(\d{2})$/.exec(gpsText);
    if (activity === null || !offset) return gps;
    const offsetMs = (Number(offset[1]) * 60 + Number(offset[2])) * 60_000;
    return offsetMs > 0 && Math.abs(gps - activity - offsetMs) <= OFFSET_TOLERANCE_MS ? gps - offsetMs : gps;
}

// Převede záznam zdroje na vozidlo, nebo vrátí null, když se na mapu nehodí
export function readVehicle(raw, now = Date.now()) {
    const state = number(raw.State);
    if (state === 255) return null;   // vypnuto

    const id = number(raw.ID);
    const lat = number(raw.Latitude), lng = number(raw.Longitude);
    if (!Number.isInteger(id) || !lat || !lng) return null;   // souřadnice 0 = bez polohy

    const fixedAt = fixTime(raw.GPSPositionDT, raw.LastActivityDT);
    if (fixedAt === null || Math.abs(now - fixedAt) > MAX_SKEW_MS) return null;

    // 2 = čeká před spojem, 3 = jede na první zastávku; spoj ještě nezačal (DUK-Q5)
    const preTrip = state === 2 || state === 3;
    // Před spojem je Delay jen čas od plánovaného odjezdu (DUK-Q14), hodnoty ≤ −30 jsou nesmysl (DUK-Q6)
    const delay = number(raw.Delay);
    const azimuth = number(raw.Azimut);

    const cisNumber = number(raw.CISLineID);
    const run = number(raw.RouteID);
    const isTrain = cisNumber === 0;   // vlak: RouteID je číslo vlaku (DUK-Q8)
    return {
        vehicle: id,
        line: String(raw.LineID ?? ''),
        lat,
        lng,
        heading: azimuth ? azimuth : null,   // přesně 0 = směr neznámý (DUK-Q13)
        delay: !preTrip && Number.isFinite(delay) && delay > -30 ? delay : null,
        cis: cisNumber > 0 ? String(cisNumber).padStart(6, '0') : null,   // DUK-Q9
        spoj: cisNumber > 0 && run > 0 ? String(run) : null,
        train: isTrain && run > 0 ? String(run) : null,
        state: preTrip ? (state === 2 ? 'waiting' : 'positioning') : 'running',
        age: Math.max(0, Math.round((now - fixedAt) / 1000)),
        stale: now - fixedAt > STALE_MS,
        // jen pro další zpracování v můstku, ven se neposílá
        fixedAt,
        departure: instant(raw.TODepartureDT),
        stationNode: number(raw.StationNode),
        finalNode: number(raw.FinalNode)
    };
}

// Vůz před spojem, jehož konec už minul, jen hlásí starý spoj z garáže (DUK-Q15).
// TODepartureDT je u něj odjezd z první zastávky; délku spoje bereme z jízdního řádu.
export function isStaleTrip(vehicle, durationMs, now = Date.now()) {
    return vehicle.state !== 'running' && vehicle.departure !== null
        && Number.isFinite(durationMs) && now > vehicle.departure + durationMs;
}

// Délka spoje z jízdního řádu na Pages ([{ name, arr, dep }]), i přes půlnoc
export function tripDurationMs(timetable) {
    if (!Array.isArray(timetable) || timetable.length < 2) return NaN;
    const minutes = (text) => {
        const match = /^(\d{1,2}):(\d{2})/.exec(text || '');
        return match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
    };
    const first = timetable[0], last = timetable[timetable.length - 1];
    const length = minutes(last.arr || last.dep) - minutes(first.dep || first.arr);
    return (length < 0 ? length + 1440 : length) * 60_000;
}

// Jeden spoj hlášený dvěma vozy: platí vedoucí vůz, dokud nemlčí 120 s (DUK-Q11).
// Vůz, který už jede, má přednost před vozem, který na spoj teprve čeká.
export function createLeadPicker() {
    const leads = new Map();   // klíč spoje → ID vedoucího vozu
    return function pickLeads(vehicles, now = Date.now()) {
        const byTrip = new Map();
        for (const vehicle of vehicles) {
            if (!vehicle.cis || !vehicle.spoj) continue;
            const key = `${vehicle.cis}_${vehicle.spoj}`;
            if (!byTrip.has(key)) byTrip.set(key, []);
            byTrip.get(key).push(vehicle);
        }
        const dropped = new Set();
        for (const [key, all] of byTrip) {
            const running = all.filter((v) => v.state === 'running');
            const candidates = running.length ? running : all;
            const current = candidates.find((v) => v.vehicle === leads.get(key));
            const lead = current && now - current.fixedAt <= LEAD_SILENT_MS
                ? current
                : candidates.reduce((a, b) => (b.fixedAt > a.fixedAt ? b : a));
            leads.set(key, lead.vehicle);
            for (const vehicle of all) if (vehicle !== lead) dropped.add(vehicle);
        }
        for (const key of leads.keys()) if (!byTrip.has(key)) leads.delete(key);
        return dropped.size ? vehicles.filter((v) => !dropped.has(v)) : vehicles;
    };
}
