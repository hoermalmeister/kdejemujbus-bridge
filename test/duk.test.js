import test from 'node:test';
import assert from 'node:assert/strict';
import { createLeadPicker, fixTime, isStaleTrip, readVehicle, tripDurationMs } from '../lib/dukVehicle.js';
import { parseVehicles } from '../lib/tmdApi.js';

const NOW = Date.parse('2026-12-09T19:01:30+01:00');
const bus = (changes = {}) => ({
    ID: 812, Delay: 3, LineID: 488, RouteID: 129, Latitude: 50.64, Longitude: 13.82, StationNode: 1575, FinalNode: 1735,
    TODepartureDT: '2026-12-09T18:58:00+01:00', LastActivityDT: '2026-12-09T19:01:25.1542984+01:00',
    CISLineID: 582488, GPSPositionDT: '2026-12-09T19:01:12+01:00', Azimut: 3, State: 0, ...changes
});

test('jedoucí autobus', () => {
    const v = readVehicle(bus(), NOW);
    assert.deepEqual([v.cis, v.spoj, v.delay, v.heading, v.state, v.age, v.stale], ['582488', '129', 3, 3, 'running', 18, false]);
});

test('linka se doplní na šest číslic, vlak má číslo vlaku', () => {
    assert.equal(readVehicle(bus({ CISLineID: 1521 }), NOW).cis, '001521');
    const train = readVehicle(bus({ CISLineID: 0, RouteID: 6114 }), NOW);
    assert.deepEqual([train.cis, train.spoj, train.train], [null, null, '6114']);
});

test('vypnutý vůz, nulové souřadnice a poloha bez času nebo starší 20 min se vynechají', () => {
    for (const change of [{ State: 255 }, { Latitude: 0 }, { GPSPositionDT: null }, { GPSPositionDT: '1970-01-01T02:00:00+02:00' },
        { GPSPositionDT: '2026-12-09T18:40:00+01:00' }]) assert.equal(readVehicle(bus(change), NOW), null);
    assert.equal(readVehicle(bus({ GPSPositionDT: '2026-12-09T18:54:00+01:00' }), NOW).stale, true);
});

test('dvakrát započtený posun se odečte, zamrzlý čas zůstane', () => {
    const at = Date.parse('2026-12-09T19:01:00+01:00');
    assert.equal(fixTime('2026-12-09T20:01:00+01:00', '2026-12-09T19:01:10+01:00'), at);
    assert.equal(fixTime('2026-12-09T19:01:00+01:00', '2026-12-09T20:01:00+01:00'), at);
});

test('zpoždění: záporné ano, nesmysl a stav před spojem ne; azimut 0 = neznámý', () => {
    assert.equal(readVehicle(bus({ Delay: -2 }), NOW).delay, -2);
    assert.equal(readVehicle(bus({ Delay: 0 }), NOW).delay, 0);
    assert.equal(readVehicle(bus({ Delay: -545 }), NOW).delay, null);
    assert.equal(readVehicle(bus({ Delay: 113, State: 3 }), NOW).delay, null);
    assert.equal(readVehicle(bus({ Azimut: 0 }), NOW).heading, null);
});

test('starý spoj poznáme jen u vozu před spojem a po konci spoje', () => {
    const duration = tripDurationMs([{ name: 'A', arr: '23:50', dep: '23:50' }, { name: 'B', arr: '00:20', dep: '00:20' }]);
    assert.equal(duration, 30 * 60_000);
    const departed = (minutes, State) => readVehicle(bus({ State, TODepartureDT: new Date(NOW - minutes * 60_000).toISOString() }), NOW);
    assert.equal(isStaleTrip(departed(45, 3), duration, NOW), true);
    assert.equal(isStaleTrip(departed(10, 3), duration, NOW), false);
    assert.equal(isStaleTrip(departed(45, 0), duration, NOW), false);
    assert.equal(isStaleTrip(departed(45, 3), NaN, NOW), false);
});

test('spoj se dvěma vozy drží vedoucí vůz, dokud nemlčí 120 s', () => {
    const pick = createLeadPicker();
    const pair = (ageA, ageB, stateA = 'running') => [
        { vehicle: 1, cis: '100305', spoj: '5', state: stateA, fixedAt: NOW - ageA * 1000 },
        { vehicle: 2, cis: '100305', spoj: '5', state: 'running', fixedAt: NOW - ageB * 1000 }];
    const ids = (list) => pick(list, NOW).map((v) => v.vehicle);
    assert.deepEqual(ids(pair(5, 20)), [1]);
    assert.deepEqual(ids(pair(100, 5)), [1]);
    assert.deepEqual(ids(pair(130, 5)), [2]);
    assert.deepEqual(ids(pair(1, 60)), [2]);
    assert.deepEqual(createLeadPicker()(pair(1, 60, 'waiting'), NOW).map((v) => v.vehicle), [2]);
    const unmatched = [{ vehicle: 1, cis: '582488', spoj: null }, { vehicle: 2, cis: '582488', spoj: null }];
    assert.equal(pick(unmatched, NOW).length, 2);
});

test('odpověď TMD', () => {
    const xml = (result) => `<Env><a:ItemList><a:PTVehicles.Member><a:ArrivalDT i:nil="true"/><a:ID>812</a:ID><a:State>1</a:State></a:PTVehicles.Member></a:ItemList><a:Result>${result}</a:Result></Env>`;
    assert.deepEqual(parseVehicles(xml('Success')), [{ ID: '812', State: '1' }]);
    assert.throws(() => parseVehicles(xml('Error')));
});
