import express from 'express';
import cors from 'cors';
import compression from 'compression';
import fs from 'fs';
import { createPositionCache } from './lib/positionCache.js';
import { jtskToWgs84 } from './lib/krovak.js';
import { getPmdpVehicles, getPmdpTrip } from './lib/pmdpStream.js';
import { getTshbVehicles } from './lib/tshbStream.js';
import { parseDpmdVehicles, parseGpxRoute } from './lib/dpmdParser.js';
import { createDpmpVehicles, getDpmpTrip } from './lib/dpmpApi.js';
import { parseDpmlbVehicles } from './lib/dpmlbParser.js';
import { createTsmkVehicles, getTsmkTrip } from './lib/tsmkApi.js';
import { getDszoVehicles, getDszoTrip } from './lib/dszoApi.js';
import { createUstiRegionVehicles, dukStatus } from './lib/portaboApi.js';
import { getDpmhkVehicles, getDpmhkRoute, getDpmhkTimetable } from './lib/dpmhkApi.js';
import { getGepardVehicles } from './lib/gepardApi.js';
import { getDpmjVehicles } from './lib/dpmjApi.js';
import { getArrivaVehicles } from './lib/arrivaApi.js';
import { matchDpmlb, scheduledVehicles, tripInfo } from './lib/dpmlbMatch.js';
import { getJmkLineResolver } from './lib/jmkLines.js';
import { checkKey, acceptPush, getPushedVehicles, pushStatus } from './lib/dpkvPush.js';
import { putRelayed, relayStatus } from './lib/relayStore.js';

// Zaseknutý zdroj nesmí držet klienta ani paměť donekonečna
const UPSTREAM_TIMEOUT_MS = 10_000;
const nativeFetch = globalThis.fetch;
globalThis.fetch = (url, options = {}) =>
    nativeFetch(url, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), ...options });

const app = express();
app.use(express.json());
app.use(cors());
app.use(compression());

const positionRoute = createPositionCache();

let jmkStops = {};
let pidTrips = {};
let pidTripsShort = {};

const manualStops = {
    "15244": "Blučina, CTP",
    "20220": "Brodek u Prostějova",
    "20221": "Hradčany-Kobeřice, Kobeřice",
    "20223": "Dobrochov, pohostinství",
    "20222": "Dobrochov",
    "20224": "Vranovice-Kelčice, Kelčice, pod mostem",
    "20225": "Dětkovice",
    "20226": "Prostějov, Brněnská",
    "20227": "Prostějov, Újezd",
    "30013": "Prostějov, aut.st.",
    "7510": "Nová Zbrojovka",
    "7506": "Mosilana",
    "20201": "Malé Hradisko",
    "20202": "Ptení, Holubice, rozcestí",
    "20203": "Stínava",
    "20204": "Vícov",
    "20206": "Plumlov, Hamry",
    "20207": "Plumlov, Žárovice",
    "20208": "Plumlov, Soběsuky",
    "20209": "Plumlov",
    "20210": "Plumlov, přehrada",
    "20211": "Mostkovice, kino",
    "20212": "Mostkovice, pomník",
    "20213": "Prostějov, Krasice, rozcestí",
    "20214": "Prostějov, nemocnice",
    "20215": "Prostějov, Floriánské náměstí",
    "20217": "Prostějov, Svatoplukova DONA"
};

try {
    if (fs.existsSync('./data/jmk_stops.json')) {
        jmkStops = JSON.parse(fs.readFileSync('./data/jmk_stops.json', 'utf8'));
    }
    if (fs.existsSync('./data/pid_cisjr.json')) {
        pidTrips = JSON.parse(fs.readFileSync('./data/pid_cisjr.json', 'utf8'));
        
        // Vytvoříme záložní slovník (odsekne datum, z 226_44_240926 udělá jen 226_44)
        for (const [key, val] of Object.entries(pidTrips)) {
            const parts = key.split('_');
            if (parts.length >= 2) {
                pidTripsShort[`${parts[0]}_${parts[1]}`] = val;
            }
        }
    }
    console.log(`Data úspěšně načtena z disku. (JMK: ${Object.keys(jmkStops).length}, PID přesný: ${Object.keys(pidTrips).length}, PID zkrácený: ${Object.keys(pidTripsShort).length})`);
} catch (e) {
    console.warn("Upozornění: JSON data zatím neexistují. Github Action je vytvoří v noci.");
}

// --- 1. ENDPOINT PRO HLAVNÍ DATA ---
app.get('/grapp', positionRoute('/grapp', async () => {
        const initResponse = await fetch('https://grapp.spravazeleznic.cz/', {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            }
        });

        if (!initResponse.ok) throw new Error(`Chyba: ${initResponse.status}`);
        const initHtml = await initResponse.text();

        let sessionId = '';
        if (initResponse.headers.getSetCookie) {
            for (const cookie of initResponse.headers.getSetCookie()) {
                if (cookie.includes('ASP.NET_SessionId')) sessionId = cookie.split(';')[0].split('=')[1];
            }
        }
        if (!sessionId) {
            const setCookieHeader = initResponse.headers.get('set-cookie') || '';
            const sessionMatch = setCookieHeader.match(/ASP\.NET_SessionId=([^;]+)/);
            if (sessionMatch) sessionId = sessionMatch[1];
        }

        let token = '';
        const hexMatches = initHtml.match(/[a-f0-9]{64}/gi);
        if (hexMatches && hexMatches.length > 0) token = hexMatches[0];

        if (!token || !sessionId) throw new Error('Nepodařilo se získat token nebo session z GRAPPu.');

        const targetUrl = `https://grapp.spravazeleznic.cz/post/trains/GetTrainsWithFilter/${token}`;
        const payload = {"CarrierCode":["991919","992230","992719","991687","993030","990010","993188","993246","993386","993295","991950","992693","991638","991976","993089","993162","991257","992636","546001","991935","991562","993444","993303","991026","991125","993345","992644","992842","991927","993170","991810","994376","993337","993204","542005","993436","f_o_r_e_i_g_n"],"PublicKindOfTrain":["LE","Ex","Sp","rj","TL","EC","SC","Os","TLX","IC","EN","R","RJ","NJ","LET","ES"],"FreightKindOfTrain":[],"KindOfExtraordinary":[],"TrainRunning":false,"PMD":false,"TrainNoChange":0,"BckTrain":false,"TrainOutOfOrder":false,"Delay":["0","30","5","60","15","61"],"DelayMin":-99999,"DelayMax":-99999,"SearchByTrainNumber":true,"SearchByTrainName":true,"SearchByTRID":false,"SearchByVehicleNumber":false,"SearchTextType":"0","SearchPhrase":"","SelectedTrain":-1,"RequestedBy":-1,"OrderedBy":"","UnRestriction":true,"PlRestriction":true,"GPS":null,"ETCS":false};

        const dataResponse = await fetch(targetUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json; charset=UTF-8',
                'Cookie': `ASP.NET_SessionId=${sessionId}; GRAPP_TechnicalCookieName=1`,
                'X-Requested-With': 'XMLHttpRequest',
                'Origin': 'https://grapp.spravazeleznic.cz',
                'Referer': 'https://grapp.spravazeleznic.cz/'
            },
            body: JSON.stringify(payload)
        });

        if (!dataResponse.ok) throw new Error(`GRAPP API chyba: ${dataResponse.status}`);
        const data = await dataResponse.json();
        
        // Zde pošleme frontendu vše, co potřebuje k dalšímu dotazování
        return { Token: token, SessionId: sessionId, Data: data };
}));

// --- 2. NOVÝ ENDPOINT PRO STAŽENÍ DETAILŮ ---
app.get('/grapp/detail', async (req, res) => {
    try {
        const { id, token, session } = req.query;
        if (!id || !token || !session) return res.status(400).send("Chybí parametry");

        const targetUrl = `https://grapp.spravazeleznic.cz/OneTrain/MainInfo/${token}?trainId=${id}&_=${Date.now()}`;
        
        // Můstek (Render) připojí správné sušenky, takže nás SŽ nevykopne
        const detailResponse = await fetch(targetUrl, {
            headers: {
                'Cookie': `ASP.NET_SessionId=${session}; GRAPP_TechnicalCookieName=1`,
                'X-Requested-With': 'XMLHttpRequest',
                'Referer': 'https://grapp.spravazeleznic.cz/'
            }
        });

        const html = await detailResponse.text();
        res.send(html);

    } catch (err) {
        res.status(500).send("Chyba při stahování detailu");
    }
});

// --- 3. NOVÝ ENDPOINT PRO TRASU VLAKU ---
app.get('/grapp/route', async (req, res) => {
    try {
        const { id, token, session } = req.query;
        if (!id || !token || !session) return res.status(400).send("Chybí parametry");

        const targetUrl = `https://grapp.spravazeleznic.cz/get/trains/train/${token}?trainId=${id}&_=${Date.now()}`;
        
        const routeResponse = await fetch(targetUrl, {
            headers: {
                'Cookie': `ASP.NET_SessionId=${session}; GRAPP_TechnicalCookieName=1`,
                'X-Requested-With': 'XMLHttpRequest',
                'Referer': 'https://grapp.spravazeleznic.cz/'
            }
        });

        if (!routeResponse.ok) throw new Error("API SŽ selhalo");
        
        const data = await routeResponse.json();
        res.json(data);

    } catch (err) {
        res.status(500).json({ error: "Chyba při stahování trasy" });
    }
});

// --- 4. NOVÝ ENDPOINT PRO JÍZDNÍ ŘÁD VLAKU ---
app.get('/grapp/timetable', async (req, res) => {
    try {
        const { id, token, session } = req.query;
        if (!id || !token || !session) return res.status(400).send("Chybí parametry");

        const targetUrl = `https://grapp.spravazeleznic.cz/OneTrain/RouteInfo/${token}?trainId=${id}&_=${Date.now()}`;
        
        const ttResponse = await fetch(targetUrl, {
            headers: {
                'Cookie': `ASP.NET_SessionId=${session}; GRAPP_TechnicalCookieName=1`,
                'X-Requested-With': 'XMLHttpRequest',
                'Referer': 'https://grapp.spravazeleznic.cz/'
            }
        });

        if (!ttResponse.ok) throw new Error("API SŽ selhalo");
        
        const html = await ttResponse.text();
        res.send(html);

    } catch (err) {
        res.status(500).send("Chyba při stahování jízdního řádu");
    }
});

// --- 5. ENDPOINT PRO PID (S chytrou iterací a fallbackem) ---
app.get('/pid', positionRoute('/pid', async () => {
        const response = await fetch('https://mapa.pid.cz/getData.php');
        if (!response.ok) throw new Error("PID API selhalo");
    
        const data = await response.json();
        
        if (data && data.trips) {
            // Iterujeme přes KLÍČE, protože PID to posílá jako objekt s IDčkama v názvech!
            for (const [key, t] of Object.entries(data.trips)) {
                
                // Extrahujeme ID
                const actualId = (typeof key === 'string' && key.includes('_')) ? key : (t.id || t.trip_id || t.tripId);
                
                // Vnutíne ID dovnitř těla dat, ať ho fronted později najde
                t.tripId = actualId;

                let cisjrData = pidTrips[actualId]; // Zkusí přesnou shodu s datem
                
                // Pokud nesedí datum (častý problém PID API vs GTFS), použijeme náš chytrý zkrácený slovník!
                if (!cisjrData && actualId) {
                    const parts = actualId.split('_');
                    if (parts.length >= 2) {
                        cisjrData = pidTripsShort[`${parts[0]}_${parts[1]}`];
                    }
                }

                // Pokud jsme našli, připojíme data
                if (cisjrData) {
                    t.cisjrLine = cisjrData.cisjrLine;
                    t.cisjrTrip = cisjrData.cisjrTrip;
                }
            }
        }
        return data;
}));

// --- NOVÝ DIAGNOSTICKÝ ENDPOINT PRO PID ---
app.get('/pid-debug', (req, res) => {
    try {
        let filesInData = [];
        try { 
            filesInData = fs.readdirSync('./data'); 
        } catch(err) { 
            filesInData = ["Složka data/ neexistuje nebo ji nelze přečíst"]; 
        }

        // Bezpečné zjištění délky slovníku (nespadne, i když je slovník null nebo nedeklarovaný)
        const safeKeys = (obj) => {
            if (obj && typeof obj === 'object') return Object.keys(obj).length;
            return `Chyba: Není objekt (je to ${obj === null ? 'null' : typeof obj})`;
        };

        const safeGet = (obj, key) => {
            if (obj && typeof obj === 'object') return obj[key] || "Nenalezeno";
            return "Nelze hledat, slovník je poškozený";
        };

        res.json({
            status: "Debug funguje bez pádu",
            zastavek_jmk: safeKeys(typeof jmkStops !== 'undefined' ? jmkStops : null),
            spoju_pid_presnych: safeKeys(typeof pidTrips !== 'undefined' ? pidTrips : null),
            spoju_pid_zkracenych: safeKeys(typeof pidTripsShort !== 'undefined' ? pidTripsShort : null),
            soubory_ve_slozce_data: filesInData,
            test_presny_226_44_240926: safeGet(typeof pidTrips !== 'undefined' ? pidTrips : null, "226_44_240926"),
            test_zkraceny_226_44: safeGet(typeof pidTripsShort !== 'undefined' ? pidTripsShort : null, "226_44")
        });
    } catch (e) {
        // Místo chyby 500 se nám ukáže přesný důvod selhání!
        res.status(200).json({ chyba_debugu: e.message, detail: e.stack });
    }
});

// --- 6. ENDPOINT PRO DETAIL PID VOZIDLA (getVehicleWindow) ---
app.get('/pid/detail', async (req, res) => {
    try {
        const { route_type, vehicle } = req.query;
        const response = await fetch('https://mapa.pid.cz/getVehicleWindow.php', {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                'Origin': 'https://mapa.pid.cz',      // <-- TYTO DVĚ HLAVIČKY CHYBĚLY
                'Referer': 'https://mapa.pid.cz/'
            },
            body: JSON.stringify({
                route_type: parseInt(route_type, 10),
                vehicle: parseInt(vehicle, 10),
                past_time: false
            })
        });

        if (!response.ok) throw new Error("PID Detail API selhalo");
        const data = await response.json(); 
        res.json(data);
    } catch (err) {
        res.status(500).send("Chyba při stahování PID detailů");
    }
});

// --- 7. ENDPOINT PRO TVAR TRASY A ZASTÁVKY PID (getShape) ---
app.get('/pid/shape', async (req, res) => {
    try {
        const { id } = req.query;
        const response = await fetch('https://mapa.pid.cz/getShape.php', {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                'Origin': 'https://mapa.pid.cz',      // <-- I SEM PRO JISTOTU
                'Referer': 'https://mapa.pid.cz/'
            },
            body: JSON.stringify({
                id: id,
                past_time: false
            })
        });

        if (!response.ok) throw new Error("PID Shape API selhalo");
        const data = await response.json(); 
        res.json(data);
    } catch (err) {
        res.status(500).send("Chyba při stahování tvaru PID trasy");
    }
});

// --- 8. ENDPOINT PRO JÍZDNÍ ŘÁD PID (getTimetable) ---
app.get('/pid/timetable', async (req, res) => {
    try {
        const { trip_id, vehicle } = req.query;
        const response = await fetch('https://mapa.pid.cz/getTimetable.php', {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                'Origin': 'https://mapa.pid.cz',
                'Referer': 'https://mapa.pid.cz/'
            },
            body: JSON.stringify({
                trip_id: trip_id,
                vehicle: vehicle ? vehicle : ""
            })
        });

        if (!response.ok) throw new Error("PID Timetable API selhalo");
        const data = await response.json(); 
        if (data && data.Vehicles) {
            data.Vehicles.forEach(v => {
                if (v.LastStopID && jmkStops[v.LastStopID]) {
                    // Do JSONu přidáme zbrusu nový klíč, který originální API nemá
                    v.LastStopName = jmkStops[v.LastStopID];
                }
            });
        }
        res.json(data);
    } catch (err) {
        res.status(500).send("Chyba při stahování PID jízdního řádu");
    }
});

let jmkToken = '';

// --- FUNKCE PRO AUTOMATICKÉ NALEZENÍ NOVÉHO TOKENU ---
// Token je base64 z "|WEB|<GUID>" a web ho předává v initializeApplication('...').
// Dřív se hledal podle pevného začátku "fFdFQnw", jenže sedmý znak závisí na prvním znaku
// GUID (číslice → "w", písmeno a–f → "x"), takže se token v části případů nenašel a můstek
// vracel 401, dokud web nevygeneroval jiný GUID. Proto token poznáváme podle obsahu.
function isJmkToken(candidate) {
    try {
        return /^\|WEB\|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(Buffer.from(candidate, 'base64').toString('utf8'));
    } catch {
        return false;
    }
}

function findJmkToken(text) {
    // 1. Přímo z volání initializeApplication('...')
    const call = /initializeApplication\(\s*['"]([A-Za-z0-9+/=_-]{20,})['"]/.exec(text);
    if (call) return call[1];
    // 2. Jakýkoli base64 řetězec, který po dekódování vypadá jako "|WEB|<GUID>"
    for (const match of text.matchAll(/['"]([A-Za-z0-9+/]{40,}={0,2})['"]/g)) {
        if (isJmkToken(match[1])) return match[1];
    }
    return null;
}

async function refreshJmkToken() {
    console.log("Získávám čerstvý IDS JMK token ze zdrojových kódů...");
    try {
        const response = await fetch('https://mapa.idsjmk.cz/', { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
        const html = await response.text();

        let token = findJmkToken(html);
        if (token) {
            jmkToken = token;
            console.log("IDS JMK Token úspěšně načten z HTML.");
            return true;
        }

        // Záloha: token v některém ze skriptů (klasických i modulových)
        const scriptUrls = new Set();
        for (const match of html.matchAll(/<script[^>]+src=["']?([^"'\s>]+)/g)) scriptUrls.add(match[1]);
        for (const match of html.matchAll(/from\s+['"]([^'"]+\.js[^'"]*)['"]/g)) scriptUrls.add(match[1]);
        for (let scriptUrl of scriptUrls) {
            if (!scriptUrl.startsWith('http')) {
                scriptUrl = 'https://mapa.idsjmk.cz' + (scriptUrl.startsWith('/') ? '' : '/') + scriptUrl;
            }
            const scriptText = await (await fetch(scriptUrl)).text();
            token = findJmkToken(scriptText);
            if (token) {
                jmkToken = token;
                console.log(`IDS JMK Token úspěšně načten z JS (${scriptUrl}).`);
                return true;
            }
        }

        console.error("Získání IDS JMK tokenu selhalo.");
        return false;
    } catch (err) {
        console.error("Chyba při vyhledávání nového tokenu:", err);
        return false;
    }
}

// --- POMOCNÁ FUNKCE PRO VOLÁNÍ API JMK (S Auto-Healingem) ---
// Obnovu tokenu sdílí všechny souběžné dotazy, ať se web IDS JMK nestahuje několikrát naráz
let jmkTokenRefresh = null;
function refreshJmkTokenOnce() {
    jmkTokenRefresh ??= refreshJmkToken().finally(() => { jmkTokenRefresh = null; });
    return jmkTokenRefresh;
}

async function requestJmk(url) {
    const response = await fetch(url, {
        headers: {
            'accept': 'application/json, text/plain, */*',
            'Origin': 'https://mapa.idsjmk.cz',
            'Referer': 'https://mapa.idsjmk.cz/',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
            'x-access-token': jmkToken
        }
    });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* odpověď není JSON */ }
    // „Chybný token" chodí s různými stavovými kódy (i 200), proto hlídáme i text odpovědi
    const tokenProblem = response.status === 401 || response.status === 403 || (text.length < 300 && /token/i.test(text));
    return { ok: response.ok && data !== null && !tokenProblem, status: response.status, text, data, tokenProblem };
}

async function fetchJmkApi(url) {
    if (!jmkToken) await refreshJmkTokenOnce();

    let result = await requestJmk(url);

    // Token mezitím vypršel (typicky po delší pauze bez dotazů) nebo zdroj vrátil chybu:
    // token obnovíme a zkusíme to jednou znovu
    if (!result.ok) {
        console.log(`IDS JMK odpovědělo ${result.status} (${result.text.slice(0, 80)}), obnovuji token...`);
        await refreshJmkTokenOnce();
        result = await requestJmk(url);
    }

    if (!result.ok) {
        // Při chybě tokenu ho zahodíme, ať se příští dotaz pokusí o čerstvý
        if (result.tokenProblem) jmkToken = '';
        throw new Error(`API JMK zamítlo přístup: ${result.status} - ${result.text.slice(0, 200)}`);
    }
    return result.data;
}

// --- 9A. ENDPOINT PRO IDS JMK (Základní polohy) ---
app.get('/idsjmk', positionRoute('/idsjmk', async () => {
        const [data, resolveLine] = await Promise.all([
            fetchJmkApi('https://mapa.idsjmk.cz/api/vehicles'),
            getJmkLineResolver().catch(() => () => null)
        ]);

        if (data && data.Vehicles) {
            data.Vehicles.forEach(v => {
                if (v.LastStopID) {
                    const name = manualStops[v.LastStopID] || jmkStops[v.LastStopID];
                    if (name) v.LastStopName = name;
                }
                // Šestimístná linka CIS JŘ (RouteID je číslo spoje); vlaky necháváme GRAPPu
                if (v.VType !== 5) {
                    const fullLine = resolveLine(v.LineName, v.RouteID);
                    if (fullLine) v.FullLine = fullLine;
                }
            });
        }
        return data;
}));

// --- 9B. ENDPOINT PRO IDS JMK (Trasa na mapě) ---
app.get('/idsjmk-route', async (req, res) => {
    try {
        const { serviceid, lineid, routeid } = req.query;
        const data = await fetchJmkApi(`https://mapa.idsjmk.cz/api/routepath?serviceid=${serviceid}&lineid=${lineid}&routeid=${routeid}`);
        res.json(data);
    } catch (err) {
        console.error("Chyba IDS JMK Trasa:", err.message);
        res.status(500).send(err.message);
    }
});

// --- 9C. ENDPOINT PRO IDS JMK (Jízdní řád) ---
app.get('/idsjmk-timetable', async (req, res) => {
    try {
        const { serviceid, lineid, routeid } = req.query;
        const data = await fetchJmkApi(`https://mapa.idsjmk.cz/api/serviceinfo?serviceid=${serviceid}&lineid=${lineid}&routeid=${routeid}`);
        
        // Názvy doplníme do všech spojů – za aktuálním mohou následovat navazující spoje
        // téhož vozidla (ContinuesWithPassengers)
        if (data && Array.isArray(data.Routes)) {
            data.Routes.flatMap(route => route.Stops || []).forEach(stop => {
                const name = manualStops[stop.StopId] || jmkStops[stop.StopId];
                stop.HasName = !!name;
                stop.StopName = name ? name : `Zastávka ID: ${stop.StopId}`;
                stop.IsVisible = stop.HasName || stop.IsPublic === true;
            });
        }
        res.json(data);
    } catch (err) {
        console.error("Chyba IDS JMK JŘ:", err.message);
        res.status(500).send(err.message);
    }
});

// Pomocná funkce pro výpočet azimutu (vychází ze sférické geometrie)
function calculateBearing(lat1, lon1, lat2, lon2) {
    const toRad = (deg) => deg * Math.PI / 180;
    const toDeg = (rad) => rad * 180 / Math.PI;

    const startLat = toRad(lat1);
    const startLng = toRad(lon1);
    const destLat = toRad(lat2);
    const destLng = toRad(lon2);

    const y = Math.sin(destLng - startLng) * Math.cos(destLat);
    const x = Math.cos(startLat) * Math.sin(destLat) -
              Math.sin(startLat) * Math.cos(destLat) * Math.cos(destLng - startLng);
    
    let bearing = Math.atan2(y, x);
    return (toDeg(bearing) + 360) % 360;
}

// --- GLOBÁLNÍ PAMĚŤ A CACHE PRO VDV ---
let vdvVehicleStates = {};

// --- 10. ENDPOINT PRO VDV (Vozidla) ---
app.get('/vdv', positionRoute('/vdv', async () => {
        const now = Date.now();

        const targetUrl = `https://mapavdv.kr-vysocina.cz/Ajax/GetPoints?t=${now}`;
        const response = await fetch(targetUrl);
        if (!response.ok) throw new Error("VDV API selhalo");
        
        const data = await response.json();
        const currentIds = new Set();
        const activeData = []; 

        data.forEach(trip => {
            currentIds.add(trip.id);
            let shouldKeep = true;

            if (!vdvVehicleStates[trip.id]) {
                vdvVehicleStates[trip.id] = {
                    lat: trip.lat,
                    lng: trip.lng,
                    heading: null,
                    staticCount: 0,
                    lastMovedTime: now
                };
                trip.heading = null;
            } else {
                const state = vdvVehicleStates[trip.id];
                if (state.lat === trip.lat && state.lng === trip.lng) {
                    state.staticCount++;
                    if (state.staticCount > 30) state.heading = null;

                    if (!state.lastMovedTime) state.lastMovedTime = now;
                    if (now - state.lastMovedTime > 10 * 60 * 1000) {
                        shouldKeep = false; 
                    }
                } else {
                    state.heading = calculateBearing(state.lat, state.lng, trip.lat, trip.lng);
                    state.lat = trip.lat;
                    state.lng = trip.lng;
                    state.staticCount = 0;
                    state.lastMovedTime = now; 
                }
                trip.heading = state.heading;
            }
            // Zdroj nově posílá azimut (azm); dopočet z pohybu zůstává jako záloha
            if (Number.isFinite(trip.azm) && trip.azm > 0) trip.heading = trip.azm;

            if (shouldKeep) {
                activeData.push(trip);
            }
        });

        // Garbage Collector
        for (const id in vdvVehicleStates) {
            if (!currentIds.has(Number(id))) delete vdvVehicleStates[id];
        }

        return activeData;
}));

// --- 11. ENDPOINT PRO VDV (Detail vozidla) ---
app.get('/vdv/detail', async (req, res) => {
    try {
        const { id } = req.query;
        if (!id) return res.status(400).send("Chybí ID");

        const targetUrl = `https://mapavdv.kr-vysocina.cz/Ajax/OpenInfoWindow?id=${id}&t=${Date.now()}`;
        const response = await fetch(targetUrl);
        if (!response.ok) throw new Error("VDV Detail API selhalo");
        
        const html = await response.text();
        res.send(html);
    } catch (err) {
        console.error("Chyba VDV Detail:", err.message);
        res.status(500).send("Chyba při stahování VDV detailů");
    }
});

// --- 12. ENDPOINT PRO VDV (Jízdní řád) ---
app.get('/vdv/timetable', async (req, res) => {
    try {
        const { id } = req.query;
        if (!id) return res.status(400).send("Chybí ID");

        const targetUrl = `https://mapavdv.kr-vysocina.cz/Ajax/GetTimetable?vehicleNumber=${id}&currentStopId=0&t=${Date.now()}`;
        const response = await fetch(targetUrl);
        if (!response.ok) throw new Error("VDV Timetable API selhalo");
        
        const html = await response.text();
        res.send(html);
    } catch (err) {
        console.error("Chyba VDV Timetable:", err.message);
        res.status(500).send("Chyba při stahování VDV JŘ");
    }
});

// --- 14. ENDPOINT PRO IREDO (CORS Proxy) ---
app.get('/iredo', positionRoute('/iredo', async () => {
        // Zvětšený Bounding Box pro celý východ ČR
        const payload = {
            "w": 14.0,
            "s": 49.0,
            "e": 17.0,
            "n": 51.5,
            "zoom": 10
        };

        // Backend posílá dotaz na IREDO (Servery CORS neřeší)
        const response = await fetch('https://iredo.online/map/mapData', {
            method: 'POST',
            headers: {
                'accept': 'application/json, text/plain, */*',
                'cache-control': 'no-cache',
                'content-type': 'application/json',
                'pragma': 'no-cache',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            },
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            throw new Error(`IREDO API chyba: ${response.status}`);
        }

        const data = await response.json();
        // Pošleme data zpět našemu frontendu
        return data;
}));

// --- 15. ENDPOINT PRO IREDO DETAIL SPOJE (CORS Proxy) ---
app.get('/iredo/detail', async (req, res) => {
    try {
        const { id } = req.query; // Přijde např. "S-662311-23"
        if (!id) return res.status(400).json({ error: "Chybí ID spoje" });

        const response = await fetch(`https://iredo.online/oredo/detail/${id}?geom=true`, {
            method: 'GET',
            headers: {
                'accept': 'application/json, text/plain, */*',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            }
        });

        if (!response.ok) {
            throw new Error(`IREDO Detail API chyba: ${response.status}`);
        }

        const data = await response.json();
        res.json(data);
    } catch (error) {
        console.error("Chyba při stahování IREDO detailu:", error.message);
        res.status(500).json({ error: "Chyba API" });
    }
});

// --- 18. ENDPOINT PRO DÚK (CORS Proxy) ---
app.get('/duk', positionRoute('/duk', async () => {
        const payload = {
            "Reload": false,
            "ShowMissingRides": true,
            "ShowVhcMarkersMinimized": true,
            "ShowVhcMarkersOwnColored": false,
            "SifterCarrierIDs": "",
            "SifterProviderIDs": ""
        };

        const response = await fetch('https://provoz.kr-ustecky.cz/TMD/API/Map/GetVhcMarkers', {
            method: 'POST',
            headers: {
                'accept': 'application/json, text/javascript, */*; q=0.01',
                'content-type': 'application/json; charset=UTF-8',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'origin': 'https://provoz.kr-ustecky.cz',
                'referer': 'https://provoz.kr-ustecky.cz/TMD'
            },
            body: JSON.stringify(payload)
        });

        if (!response.ok) throw new Error(`DÚK API chyba: ${response.status}`);
        
        return await response.json();
}));

// --- 19. ENDPOINT PRO DÚK DETAIL (CORS Proxy) ---
app.get('/duk/detail', async (req, res) => {
    try {
        const { id } = req.query; // Čteme bezpečně z URL (např. /duk/detail?id=454)
        if (!id) return res.status(400).json({ error: "Chybí ID vozu" });

        // DÚK server vyžaduje POST, takže Můstek to zařídí
        const response = await fetch('https://provoz.kr-ustecky.cz/TMD/ItemDetails/Get', {
            method: 'POST',
            headers: {
                'accept': '*/*',
                'content-type': 'application/json; charset=UTF-8',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'origin': 'https://provoz.kr-ustecky.cz',
                'referer': 'https://provoz.kr-ustecky.cz/TMD',
                // Přidáno pro uklidnění ASP.NET serveru
                'cookie': 'MapPref_0={"AutoDetectLocation":false}; ASP.NET_SessionId=dummy123456789'
            },
            // DÚK očekává v JSONu klíč jako velké "ID"
            body: JSON.stringify({ ID: parseInt(id, 10) }) 
        });

        if (!response.ok) throw new Error(`DÚK Detail API chyba: ${response.status}`);
        
        // Zde vracíme čisté HTML, nikoliv JSON
        const html = await response.text(); 
        res.send(html);
    } catch (error) {
        console.error("Chyba při stahování DÚK detailu:", error.message);
        res.status(500).send("");
    }
});

// --- 19B. ENDPOINT PRO STOPU VOZIDLA DÚK (projetá trasa a plán před vozidlem) ---
app.get('/duk/trace', async (req, res) => {
    try {
        const id = parseInt(req.query.id, 10);
        if (!id) return res.status(400).json({ error: "Chybí ID vozu" });

        const response = await fetch('https://provoz.kr-ustecky.cz/TMD/API/Map/GetVhcTraceMarkers', {
            method: 'POST',
            headers: {
                'accept': 'application/json, text/javascript, */*; q=0.01',
                'content-type': 'application/json; charset=UTF-8',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'x-requested-with': 'XMLHttpRequest',
                'origin': 'https://provoz.kr-ustecky.cz',
                'referer': 'https://provoz.kr-ustecky.cz/TMD',
                'cookie': 'MapPref_0={"AutoDetectLocation":false}; ASP.NET_SessionId=dummy123456789'
            },
            body: JSON.stringify({ VhcID: id })
        });

        if (!response.ok) throw new Error(`DÚK Trace API chyba: ${response.status}`);
        res.json(await response.json());
    } catch (error) {
        console.error("Chyba při stahování stopy DÚK:", error.message);
        res.status(500).json({ ItemL: [] });
    }
});

// --- 20. PROXY PRO DÚK TRASY (Geometrie linky) ---
    app.post('/duk/route', async (req, res) => {
    try {
        const { line_displayed, trip } = req.body;

        if (!line_displayed || !trip) {
            return res.status(400).json({ error: "Chybí parametry line_displayed nebo trip." });
        }

        const targetUrl = 'https://dukfinder.sap1k.cz/api/GetTripGeometry';

        const response = await fetch(targetUrl, {
            method: 'POST',
            headers: {
                'accept': '*/*',
                'content-type': 'application/json',
                'cache-control': 'no-cache',
                // Těmito hlavičkami předstíráme, že jsme originální web Dukfinderu
                'origin': 'https://dukfinder.sap1k.cz',
                'referer': 'https://dukfinder.sap1k.cz/mapa',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
            },
            body: JSON.stringify({
                line_displayed: String(line_displayed),
                trip: parseInt(trip, 10)
            })
        });

        if (!response.ok) {
            throw new Error(`Dukfinder API vrátilo chybu: ${response.status}`);
        }

        const data = await response.json();
        res.json(data);
    } catch (err) {
        console.error("Chyba při stahování trasy DÚK přes proxy:", err.message);
        res.status(500).json({ error: err.message });
    }
});

// --- 21. IDPK Můstek ---
// --- GLOBÁLNÍ PAMĚŤ A CACHE PRO IDPK ---
const idpkHistory = new Map();

// --- 1. Poloha vozů IDPK ---
app.get('/idpk', positionRoute('/idpk', async () => {
        const now = Date.now();

        const response = await fetch('https://pvvd.idpk.cz/Ajax/GetPoints');
        if (!response.ok) throw new Error(`IDPK API chyba: ${response.status}`);
        const rawData = await response.json();
        
        const vehicles = Array.isArray(rawData) ? rawData : (rawData.data || rawData.points || []);
        const currentIds = new Set();
        const activeVehicles = [];

        vehicles.forEach(v => {
            currentIds.add(v.id);
            let heading = null;
            let shouldKeep = true;
            
            if (idpkHistory.has(v.id)) {
                const prev = idpkHistory.get(v.id);
                if (prev.lat !== v.lat || prev.lng !== v.lng) {
                    heading = calculateBearing(prev.lat, prev.lng, v.lat, v.lng);
                    prev.heading = heading; 
                    prev.lat = v.lat;
                    prev.lng = v.lng;
                    prev.lastMovedTime = now; 
                } else {
                    heading = prev.heading; 
                    if (now - prev.lastMovedTime > 10 * 60 * 1000) {
                        shouldKeep = false; 
                    }
                }
            } else {
                idpkHistory.set(v.id, { lat: v.lat, lng: v.lng, heading: null, lastMovedTime: now });
            }
            
            // Zdroj nově posílá azimut (azm); dopočet z pohybu zůstává jako záloha
            if (Number.isFinite(v.azm) && v.azm > 0) heading = v.azm;

            if (shouldKeep) {
                activeVehicles.push({ ...v, bearing: heading });
            }
        });

        // Garbage Collector
        for (const key of idpkHistory.keys()) {
            if (!currentIds.has(key)) idpkHistory.delete(key);
        }

        return activeVehicles;
}));

// --- 2. Detail vozu IDPK ---
app.get('/idpk/detail', async (req, res) => {
    try {
        const id = req.query.id;
        const response = await fetch(`https://pvvd.idpk.cz/Ajax/OpenInfoWindow?id=${id}`);
        const text = await response.text();
        res.send(text);
    } catch (e) {
        res.status(500).send('Error');
    }
});

// --- 3. Jízdní řád IDPK ---
app.get('/idpk/timetable', async (req, res) => {
    try {
        const id = req.query.id;
        const response = await fetch(`https://pvvd.idpk.cz/Ajax/GetTimetable?vehicleNumber=${id}&currentStopId=0`);
        const text = await response.text();
        res.send(text);
    } catch (e) {
        res.status(500).send('Error');
    }
});

// --- 22. ZDROJE NA MPVNET (ODIS, IDZK, IDOL, IDESKA) ---
// Všechny portály mají stejné rozhraní, liší se jen názvem v adrese
const MPV_PORTALS = ['odis', 'zlin', 'idol', 'jikord'];
const MPV_BOUNDS = { w: 11.5, s: 48.3, e: 19.2, n: 51.4, zoom: 12, showStops: false, mapFilterId: null };
const MPV_TRAIN_CATEGORY = 1;

async function postMpv(portal, path, body) {
    return fetch(`https://mpvnet.cz/${portal}/${path}`, {
        method: 'POST',
        headers: {
            'accept': 'application/json, text/javascript, */*; q=0.01',
            'content-type': 'application/json; charset=UTF-8',
            'x-requested-with': 'XMLHttpRequest',
            'origin': 'https://mpvnet.cz',
            'referer': `https://mpvnet.cz/${portal}/map`,
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        body: JSON.stringify(body)
    });
}

function readMpvTrip(req) {
    const { num1, num2, cat } = req.query;
    return num1 && num2 && cat !== undefined ? { num1: String(num1), num2: String(num2), cat: String(cat) } : null;
}

// Dopočet spojů z polohy nesmí zdržet polohy: když se párovací data teprve stahují (první
// dotaz, obnova po 6 h), vrátíme vozy bez spoje a dopočet doběhne pro příští aktualizaci
const MATCH_BUDGET_MS = 3000;
function withinBudget(tasks) {
    return Promise.race([Promise.all(tasks), new Promise((resolve) => setTimeout(resolve, MATCH_BUDGET_MS))]);
}

// DPO (MHD Ostrava) má v ODISu krátké číslo linky a vlastní číslo spoje, které není spojem
// CIS JŘ. Šestimístná linka je 915 + číslo, spoj dopočteme z polohy, času, zpoždění,
// příští/poslední a cílové zastávky. cn: 0 linka, 2 spoj, 3 poslední, 5 příští, 9 cíl.
async function addDpoRuns(vehicles) {
    await withinBudget(vehicles.map(async (vehicle) => {
        if (vehicle.external || String(vehicle.cr || '').replace(/<[^>]*>/g, '').trim() !== 'DPO') return;
        const fields = String(vehicle.cn || '').split('|');
        if (!/^\d{1,3}$/.test(fields[0] || '')) return;
        const cisLine = '915' + fields[0].padStart(3, '0');
        vehicle.cisLine = cisLine;
        const match = await matchDpmlb(cisLine, vehicle.x, vehicle.y, vehicle.dm || 0, {
            lastName: fields[3] || fields[5],
            finalName: fields[9]
        }).catch(() => null);
        if (match) vehicle.cisRun = match.run;
    }));
    return vehicles;
}

for (const portal of MPV_PORTALS) {
    app.get(`/mpv/${portal}`, positionRoute(`/mpv/${portal}`, async () => {
        const response = await postMpv(portal, 'map/mapData', MPV_BOUNDS);
        if (!response.ok) throw new Error(`MPV ${portal} chyba: ${response.status}`);
        const data = await response.json();
        // Posíláme jen autobusy a jen údaje, které frontend používá
        const own = (data.transmitters || [])
            .filter(v => v.cat !== MPV_TRAIN_CATEGORY && String(v.cn || '').includes('|'))
            .map(({ x, y, ico, dm, cr, cn, cat }) => ({ x, y, ico, dm, cr, cat, cn }));
        // Vozy ostatních IDS mají údaje v "extrads" a zdroj k nim nedává trasu ani jízdní řád
        const external = (data.external || [])
            .filter(v => String(v.extrads || '').includes('|'))
            .map(({ x, y, ico, dm, cr, extrads, cat }) => ({ x, y, ico, dm, cr, cat, cn: extrads, external: true }));
        if (portal === 'odis') await addDpoRuns(own);
        return [...own, ...external];
    }));

    app.get(`/mpv/${portal}/route`, async (req, res) => {
        try {
            const trip = readMpvTrip(req);
            if (!trip) return res.status(400).json({ shape: null });
            const response = await postMpv(portal, 'map/getRoute', { ...trip, carrier: 0, cat: Number(trip.cat), trajectory: true });
            if (!response.ok) throw new Error(`MPV trasa chyba: ${response.status}`);
            const data = await response.json();
            res.json({ shape: (data.routeStops || []).map(point => [point.y, point.x]) });
        } catch (error) {
            console.error(`Chyba trasy MPV ${portal}:`, error.message);
            res.status(500).json({ shape: null });
        }
    });

    app.get(`/mpv/${portal}/timetable`, async (req, res) => {
        try {
            const trip = readMpvTrip(req);
            if (!trip) return res.status(400).send('');
            const response = await postMpv(portal, 'mapapi/timetable', trip);
            if (!response.ok) throw new Error(`MPV JŘ chyba: ${response.status}`);
            res.send(await response.text());
        } catch (error) {
            console.error(`Chyba JŘ MPV ${portal}:`, error.message);
            res.status(500).send('');
        }
    });
}

// --- 23. IDOK (Dopravní portál Karlovy Vary) ---
const IDOK_URL = 'https://dopravniportal.dpkv.cz/dic';
const IDOK_EXTENT = { xmin: -900000, xmax: -790000, ymin: -1060000, ymax: -960000 };
const IDOK_LINE_LAYERS = ['Denni linky polyline', 'Nocni linky polyline', 'Zvlastni linky polyline', 'Primestske linky polyline'];
const IDOK_ROUTES_TTL_MS = 6 * 60 * 60 * 1000;
const IDOK_HEADERS = {
    'accept': 'application/json, text/javascript, */*; q=0.01',
    'x-requested-with': 'XMLHttpRequest',
    'origin': 'https://dopravniportal.dpkv.cz',
    'referer': `${IDOK_URL}/`,
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
};

async function fetchIdokLayers(layers) {
    const response = await fetch(`${IDOK_URL}/FeatureService/GetFeatures`, {
        method: 'POST',
        headers: { ...IDOK_HEADERS, 'content-type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({
            scale: 40000,
            resolution: 10.583354500042335,
            extent: IDOK_EXTENT,
            layerFilterList: layers.map(id => ({ id }))
        })
    });
    if (!response.ok) throw new Error(`IDOK chyba: ${response.status}`);
    const data = await response.json();
    return (data.layers || []).flatMap(layer => layer.featureList || []);
}

function decodeIdokIntegers(encoded) {
    const values = [];
    let index = 0;
    while (index < encoded.length) {
        let shift = 0, result = 0, byte;
        do {
            byte = encoded.charCodeAt(index++) - 63;
            result |= (byte & 0x1f) << shift;
            shift += 5;
        } while (byte >= 0x20);
        values.push(result & 1 ? ~(result >> 1) : result >> 1);
    }
    return values;
}

// "g" je "<délky úseků> <body>". Obojí je kódované jako polyline, body jsou S-JTSK v decimetrech.
function decodeIdokGeometry(geometry) {
    const [lengthsPart, pointsPart] = String(geometry).split(' ');
    if (!pointsPart) return [];
    const values = decodeIdokIntegers(pointsPart);
    const points = [];
    let x = 0, y = 0;
    for (let i = 0; i + 1 < values.length; i += 2) {
        x += values[i];
        y += values[i + 1];
        points.push(jtskToWgs84(x / 10, y / 10).map(value => Number(value.toFixed(6))));
    }
    const lines = [];
    let start = 0;
    for (const length of decodeIdokIntegers(lengthsPart)) {
        const line = points.slice(start, start + length);
        if (line.length >= 2) lines.push(line);
        start += length;
    }
    return lines;
}

app.get('/idok', positionRoute('/idok', async () => {
    const features = await fetchIdokLayers(['RT spoje point']);
    return features.map(feature => {
        const [lng, lat] = jtskToWgs84(feature.x, feature.y);
        const angle = /rotate\((-?[\d.]+)deg\)/.exec(feature.html || '');
        const label = /rtconn-text[^>]*>([^<]*)</.exec(feature.html || '');
        return {
            id: feature.id,
            lat: Number(lat.toFixed(6)),
            lng: Number(lng.toFixed(6)),
            heading: angle ? Number(angle[1]) : null,
            label: label ? label[1].trim() : null
        };
    });
}));

app.get('/idok/detail', async (req, res) => {
    try {
        const { id } = req.query;
        if (!/^\w+_\d+$/.test(String(id || ''))) return res.status(400).send('');
        const context = encodeURIComponent(JSON.stringify({ id }));
        const response = await fetch(`${IDOK_URL}/Map/RTConnTooltip?context=${context}`, { headers: IDOK_HEADERS });
        if (!response.ok) throw new Error(`IDOK detail chyba: ${response.status}`);
        res.send(await response.text());
    } catch (error) {
        console.error("Chyba detailu IDOK:", error.message);
        res.status(500).send('');
    }
});

// Trasy linek se mění málokdy, proto je držíme několik hodin
let idokRoutes = { lines: new Map(), loadedAt: 0, request: null };

async function getIdokRoutes() {
    if (Date.now() - idokRoutes.loadedAt < IDOK_ROUTES_TTL_MS) return idokRoutes.lines;
    idokRoutes.request ??= fetchIdokLayers(IDOK_LINE_LAYERS)
        .then(features => {
            idokRoutes.lines = new Map(features.map(feature => [String(feature.id), feature.g]));
            idokRoutes.loadedAt = Date.now();
            return idokRoutes.lines;
        })
        .finally(() => { idokRoutes.request = null; });
    return idokRoutes.request;
}

app.get('/idok/route', async (req, res) => {
    try {
        const geometry = (await getIdokRoutes()).get(String(req.query.line));
        res.json({ lines: geometry ? decodeIdokGeometry(geometry) : null });
    } catch (error) {
        console.error("Chyba trasy IDOK:", error.message);
        res.status(500).json({ lines: null });
    }
});

// --- 24. PMDP (Plzeň) ---
app.get('/pmdp', positionRoute('/pmdp', getPmdpVehicles));

app.get('/pmdp/trip', async (req, res) => {
    try {
        const id = parseInt(req.query.id, 10);
        if (!id) return res.status(400).json({ error: 'Chybí ID spoje' });
        res.json(await getPmdpTrip(id));
    } catch (error) {
        console.error('Chyba spoje PMDP:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// --- 25. TSHB (MHD Havlíčkův Brod) ---
app.get('/tshb', positionRoute('/tshb', getTshbVehicles));

// --- 26. DPMD (Děčín) ---
// Trasy jsou v každé odpovědi zdroje, ale klient je potřebuje jen u vybraného vozu
let dpmdRoutes = new Map();

app.get('/dpmd', positionRoute('/dpmd', async () => {
    const response = await fetch(`https://tabla.dpmdas.cz/data/TrafficState.js?v=${Date.now()}`, {
        headers: { 'origin': 'https://doprava.dpmdas.cz', 'referer': 'https://doprava.dpmdas.cz/' }
    });
    if (!response.ok) throw new Error(`DPMD chyba: ${response.status}`);
    const routes = new Map();
    const vehicles = parseDpmdVehicles(await response.text()).map(({ gpx, ...vehicle }) => {
        if (gpx) routes.set(vehicle.vehicle, gpx);
        return vehicle;
    });
    dpmdRoutes = routes;
    return vehicles;
}));

app.get('/dpmd/route', (req, res) => {
    const route = parseGpxRoute(dpmdRoutes.get(String(req.query.vehicle)));
    if (route.length < 2) return res.status(404).json({ error: 'Trasa není k dispozici' });
    res.json(route);
});

// --- 27. DPMP (Pardubice) ---
app.get('/dpmp', positionRoute('/dpmp', createDpmpVehicles(calculateBearing)));

app.get('/dpmp/trip', async (req, res) => {
    try {
        const { line, connection } = req.query;
        if (!/^\w+$/.test(line || '') || !/^\d+$/.test(connection || '')) {
            return res.status(400).json({ error: 'Chybí linka nebo spoj' });
        }
        res.json(await getDpmpTrip(line, connection));
    } catch (error) {
        console.error('Chyba spoje DPMP:', error.message);
        res.status(502).json({ error: error.message });
    }
});

// --- 28. DPMLB (Mladá Boleslav) ---
app.get('/dpmlb', positionRoute('/dpmlb', async () => {
    const response = await fetch('https://preparator.eternal.cz/services/mboleslav/bus_positions?guid=146&ext=MBoleslav2');
    if (!response.ok) throw new Error(`DPMLB chyba: ${response.status}`);
    const vehicles = parseDpmlbVehicles(await response.text());
    // Zdroj nemá číslo spoje: dopočteme ho z polohy, času a zpoždění, ať máme jízdní řád a trasu
    await Promise.all(vehicles.map(async (vehicle) => {
        if (!vehicle.fullLine) return;
        const match = await matchDpmlb(vehicle.fullLine, vehicle.lat, vehicle.lng, vehicle.delay || 0);
        if (match) {
            vehicle.run = match.run;
            vehicle.stopIndex = match.stopIndex;
            // Směr vezmeme z dopočteného spoje, když ho zdroj neposlal (linky zadané číslem)
            if (!vehicle.destination && match.hs) vehicle.destination = match.hs;
        }
    }));
    return vehicles;
}));

// --- 29. TSMK (Kroměříž) ---
app.get('/tsmk', positionRoute('/tsmk', createTsmkVehicles(calculateBearing)));

app.get('/tsmk/trip', async (req, res) => {
    try {
        const { line, connection } = req.query;
        if (!/^\w+$/.test(line || '') || !/^\d+$/.test(connection || '')) {
            return res.status(400).json({ error: 'Chybí linka nebo spoj' });
        }
        res.json(await getTsmkTrip(line, connection));
    } catch (error) {
        console.error('Chyba spoje TSMK:', error.message);
        res.status(502).json({ error: error.message });
    }
});

// --- 30. DSZO (Zlín–Otrokovice) ---
app.get('/dszo', positionRoute('/dszo', async () => {
    // DSZO nemá čísla spojů ani trasy; vezmeme je z IDZK (mpvnet/zlin), kde jsou vozy DSZO
    // vedené s evidenčním číslem v cn[11]. Párujeme přesně podle čísla vozu.
    const [vehicles, idzk] = await Promise.all([
        getDszoVehicles(),
        postMpv('zlin', 'map/mapData', MPV_BOUNDS).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    ]);
    const byVehicle = new Map();
    for (const item of idzk?.transmitters || []) {
        if (String(item.cr || '').replace(/<[^>]*>/g, '').trim() !== 'DSZO') continue;
        const fields = String(item.cn || '').split('|');
        const number = /(\d+)/.exec(fields[11] || '');
        if (number) byVehicle.set(number[1], { line: fields[0], run: fields[2], cat: item.cat });
    }
    for (const vehicle of vehicles) {
        const trip = byVehicle.get(String(vehicle.vehicle));
        if (trip) { vehicle.idzk = trip; vehicle.spoj = trip.run; }
    }
    // Číslo spoje IDZK není číslo spoje CIS JŘ, proto spoj dopočteme z polohy, času, zpoždění
    // a názvů poslední a cílové zastávky. Linky 825xxx, jen 55, 56, 57 a 93 jsou 826xxx.
    await withinBudget(vehicles.map(async (vehicle) => {
        const number = String(vehicle.line || '');
        if (!/^\d{1,3}$/.test(number)) return;
        vehicle.fullLine = (['55', '56', '57', '93'].includes(number) ? '826' : '825') + number.padStart(3, '0');
        const match = await matchDpmlb(vehicle.fullLine, vehicle.lat, vehicle.lng, vehicle.delay || 0, {
            lastName: vehicle.stop,
            finalName: vehicle.destination
        }).catch(() => null);
        if (match) {
            vehicle.run = match.run;
            vehicle.stopIndex = match.stopIndex;
            vehicle.stopMatched = match.stopMatched;
        }
    }));
    return vehicles;
}));

app.get('/dszo/trip', async (req, res) => {
    try {
        const { vuz, zast } = req.query;
        if (!/^\w+$/.test(vuz || '') || !/^\w+$/.test(zast || '')) {
            return res.status(400).json({ error: 'Chybí vůz nebo zastávka' });
        }
        res.json(await getDszoTrip({ vuz, zast, zpozdeni: req.query.zpozdeni, nizkopodlazni: req.query.nizkopodlazni }));
    } catch (error) {
        console.error('Chyba spoje DSZO:', error.message);
        res.status(502).json({ error: error.message });
    }
});

// --- 31. ÚSTECKÝ KRAJ: DPMÚL (Ústí n. L.) a MDT (Teplice) z Portaba, DÚK z dispečinku TMD ---
app.get('/dpmul', positionRoute('/dpmul', createUstiRegionVehicles('dpmul', calculateBearing)));
app.get('/mdt', positionRoute('/mdt', createUstiRegionVehicles('mdt', calculateBearing)));
// Cesta /duk/portabo zůstává kvůli mapě a sdíleným odkazům (ID vozidel); Portabo je teď jen záloha TMD
app.get('/duk/portabo', positionRoute('/duk/portabo', createUstiRegionVehicles('duk', calculateBearing)));
// Odkud se DÚK právě bere a proč případně ne z TMD
app.get('/duk/status', (req, res) => res.json(dukStatus()));

// --- 32. DPMHK (Hradec Králové, qrbus) ---
// Šestimístná linka je 615 + číslo linky; číslo spoje zdroj nemá (tn je interní číslo),
// proto ho dopočteme z polohy, času, zpoždění a názvů poslední a cílové zastávky
app.get('/dpmhk', positionRoute('/dpmhk', async () => {
    const vehicles = await getDpmhkVehicles();
    await withinBudget(vehicles.map(async (vehicle) => {
        const number = String(vehicle.line || '');
        if (!/^\d{1,3}$/.test(number)) return;   // přejezdy ("-") a neznámé linky
        vehicle.fullLine = '615' + number.padStart(3, '0');
        const match = await matchDpmlb(vehicle.fullLine, vehicle.lat, vehicle.lng, vehicle.delay || 0, {
            lastName: vehicle.stop,
            finalName: vehicle.destination
        }).catch(() => null);
        if (match) vehicle.run = match.run;
    }));
    return vehicles;
}));

app.get('/dpmhk/route', async (req, res) => {
    try {
        const { lineId, routeId } = req.query;
        if (!/^\d+$/.test(lineId || '') || !/^\d+$/.test(routeId || '')) {
            return res.status(400).json({ error: 'Chybí lineId nebo routeId' });
        }
        const shape = await getDpmhkRoute(lineId, routeId);
        if (shape.length < 2) return res.status(404).json({ error: 'Trasa není k dispozici' });
        res.json({ shape });
    } catch (error) {
        console.error('Chyba trasy DPMHK:', error.message);
        res.status(502).json({ error: error.message });
    }
});

app.get('/dpmhk/timetable', async (req, res) => {
    try {
        const { line, trip, route, obu } = req.query;
        if (!/^\d+$/.test(trip || '') || !/^\d+$/.test(obu || '') || !route) {
            return res.status(400).json({ error: 'Chybí trip, route nebo obu' });
        }
        const stops = await getDpmhkTimetable(line, trip, route, obu);
        if (!stops.length) return res.status(404).json({ error: 'Jízdní řád není k dispozici' });
        res.json({ stops });
    } catch (error) {
        console.error('Chyba jízdního řádu DPMHK:', error.message);
        res.status(502).json({ error: error.message });
    }
});

// --- 33. Gepard Express (úzkokolejky JHMD) ---
app.get('/gepard', positionRoute('/gepard', getGepardVehicles));

// --- 34. DPMJ (Jihlava) ---
app.get('/dpmj', positionRoute('/dpmj', async () => {
    const vehicles = await getDpmjVehicles();
    // Zdroj nemá číslo spoje: dopočteme ho z polohy, času a zpoždění; poslední a cílová
    // zastávka (souřadnice z číselníku zastávek) výběr zpřesňují
    await Promise.all(vehicles.map(async (vehicle) => {
        const hints = vehicle.hints;
        delete vehicle.hints;
        const match = await matchDpmlb(vehicle.fullLine, vehicle.lat, vehicle.lng, vehicle.delay || 0, hints);
        if (match) {
            vehicle.run = match.run;
            vehicle.stopIndex = match.stopIndex;
            vehicle.stopMatched = match.stopMatched;
            if (!vehicle.destination && match.hs) vehicle.destination = match.hs;
        }
    }));
    return vehicles;
}));

// --- 35. Arriva: MHD Kladno a Arriva Express ---
// Zdroj nemá číslo spoje: dopočteme ho z polohy, času a zpoždění s nápovědou podle názvu
// poslední a cílové zastávky (zdroj posílá jen jména)
async function arrivaWithRuns(type) {
    const vehicles = await getArrivaVehicles(type);
    await Promise.all(vehicles.map(async (vehicle) => {
        const match = await matchDpmlb(vehicle.fullLine, vehicle.lat, vehicle.lng, vehicle.delay || 0, {
            lastName: vehicle.stop,
            finalName: vehicle.destination
        });
        if (match) {
            vehicle.run = match.run;
            vehicle.stopIndex = match.stopIndex;
            vehicle.stopMatched = match.stopMatched;
            if (!vehicle.destination && match.hs) vehicle.destination = match.hs;
        }
    }));
    return vehicles;
}
app.get('/kladno', positionRoute('/kladno', () => arrivaWithRuns('Kladno')));
app.get('/arrivaex', positionRoute('/arrivaex', () => arrivaWithRuns('Express')));

// --- 36. Linky bez real-time poloh: teoretická poloha podle jízdního řádu ---
// /scheduled/705100 (MHD Ústí nad Orlicí), /scheduled/635007 (MHD Jičín), /scheduled/495712 (MHD Tachov),
// /scheduled/696002 (MHD Špindlerův Mlýn)
const SCHEDULED_LINES = {
    '705100': { line: '100' },
    '635007': { line: '7' },
    '495712': { line: '712' },
    '696002': { line: '2' }
};
for (const [fullLine, info] of Object.entries(SCHEDULED_LINES)) {
    app.get(`/scheduled/${fullLine}`, positionRoute(`/scheduled/${fullLine}`, async () => {
        const vehicles = await scheduledVehicles(fullLine);
        return vehicles.map((v) => ({ ...v, vehicle: v.run, line: info.line, fullLine, delay: 0, estimated: true }));
    }));
}

// --- 37. DPKV (Karlovy Vary) – data posílá telefon v ČR (portál datacentra nepouští) ---
app.post('/dpkv/push', express.json({ limit: '512kb' }), (req, res) => {
    if (!checkKey(req.get('x-dpkv-key'))) return res.status(401).json({ error: 'Neplatný klíč' });
    try {
        res.json({ ok: true, vehicles: acceptPush(req.body) });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});
app.get('/dpkv/status', (req, res) => res.json(pushStatus()));

// Další zdroje, které za můstek stahuje telefon (DPMJ): { source, data } = surová odpověď zdroje
app.post('/relay/push', express.json({ limit: '2mb' }), (req, res) => {
    if (!checkKey(req.get('x-dpkv-key'))) return res.status(401).json({ error: 'Neplatný klíč' });
    try {
        putRelayed(String(req.body?.source || ''), req.body?.data);
        res.json({ ok: true });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});
app.get('/relay/status', (req, res) => res.json(relayStatus()));
app.get('/dpkv', positionRoute('/dpkv', async () => {
    const vehicles = getPushedVehicles();
    // Číslo spoje známe: cíl a poslední zastávku dobereme z jízdního řádu
    await Promise.all(vehicles.map(async (vehicle) => {
        if (!vehicle.fullLine) return;
        const info = await tripInfo(vehicle.fullLine, vehicle.run, vehicle.lat, vehicle.lng).catch(() => null);
        if (info) {
            // cíl z jízdního řádu (shoduje se s ním jízdní řád v detailu), portál jako záloha
            vehicle.destination = info.destination || vehicle.destination;
            vehicle.stopIndex = info.stopIndex;
            vehicle.stop = info.stop;
            vehicle.stopMatched = true;
        }
    }));
    return vehicles;
}));

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
    console.log(`GRAPP Můstek naslouchá na portu ${PORT}`);
    refreshJmkToken();
});
