#!/usr/bin/env python3
"""Z celostátního GTFS (JDF) vytvoří malé soubory s trasami po linkách pro GitHub Pages.

Celý feed se nikdy nenačítá do paměti: shapes.txt se čte po řádcích přímo ze ZIPu
a drží se jen tvary spojů, které pojedou v následujících dnech.

Výstup: <out>/routes/<linka>.json
  {"base": "20261103", "shapes": ["<polyline>", ...], "trips": {"<spoj>": [[index_tvaru, maska_dnů], ...]}}
Bit N v masce znamená, že varianta jede v den base + N.

U linek bez vlastního jízdního řádu (MHD Havlíčkův Brod) navíc <out>/timetables/<linka>_<spoj>.json
  [{"name": "...", "arr": "08:35", "dep": "08:35"}, ...]
"""
import csv
import io
import json
import math
import os
import sys
import zipfile
from collections import defaultdict
from datetime import date, timedelta

WINDOW_DAYS = 8
TOLERANCE_M = 10.0
# Arriva: MHD Kladno (2256xx) a linky Arriva Express (AEx) – přidat, když AEx dostane novou linku
ARRIVA_EXPRESS_LINES = ('157710', '580916', '721341')
# Linky bez real-time poloh, pro které ukazujeme teoretickou polohu podle jízdního řádu
# (MHD Ústí nad Orlicí, Jičín, Tachov, Špindlerův Mlýn)
SCHEDULED_LINES = ('705100', '635007', '495712', '696002')
# Krajské linky Ústeckého kraje (DÚK z Portaba): 502xxx, 512xxx … 592xxx
DUK_LINES = tuple(f'5{d}2' for d in range(10))
TIMETABLE_LINE_PREFIXES = ('6050', '2651', '595', '585', '765', '2256', '4250') + DUK_LINES + ARRIVA_EXPRESS_LINES + SCHEDULED_LINES
# DSZO (Zlín-Otrokovice): 825xxx, linky 55, 56, 57 a 93 mají 826xxx
DSZO_LINES = ('825', '826055', '826056', '826057', '826093')
# Linky, pro které navíc ukládáme data k dopočtu spoje z polohy a času
# (DPMLB, DPMÚL, DPMJ, Arriva, DPKV, DPMHK 615xxx, DSZO, DPO 915xxx)
MATCH_LINE_PREFIXES = ('2651', '595', '765', '2256', '4250', '615', '915') + DSZO_LINES + ARRIVA_EXPRESS_LINES + SCHEDULED_LINES
# Oblast IDS JMK: linky se zastávkou v tomto obdélníku dostanou překlad krátké číslo -> šestimístná linka
JMK_BBOX = (48.55, 49.65, 15.5, 17.7)   # lat min, lat max, lon min, lon max


def rows(archive, name):
    with archive.open(name) as raw:
        yield from csv.DictReader(io.TextIOWrapper(raw, encoding='utf-8-sig', newline=''))


def parse_date(text):
    return date(int(text[:4]), int(text[4:6]), int(text[6:8]))


def service_masks(archive, base):
    masks = defaultdict(int)
    weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
    for row in rows(archive, 'calendar.txt'):
        start, end = parse_date(row['start_date']), parse_date(row['end_date'])
        for offset in range(WINDOW_DAYS):
            day = base + timedelta(days=offset)
            if start <= day <= end and row[weekdays[day.weekday()]] == '1':
                masks[row['service_id']] |= 1 << offset
    for row in rows(archive, 'calendar_dates.txt'):
        offset = (parse_date(row['date']) - base).days
        if 0 <= offset < WINDOW_DAYS:
            if row['exception_type'] == '1':
                masks[row['service_id']] |= 1 << offset
            else:
                masks[row['service_id']] &= ~(1 << offset)
    return masks


def simplify(points):
    """Douglas-Peucker s tolerancí v metrech."""
    if len(points) < 3:
        return points
    scale = 111320 * math.cos(math.radians(points[0][0]))
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        first, last = stack.pop()
        ax, ay = points[first][1] * scale, points[first][0] * 111320
        bx, by = points[last][1] * scale, points[last][0] * 111320
        dx, dy = bx - ax, by - ay
        length = dx * dx + dy * dy
        worst, worst_index = 0.0, -1
        for i in range(first + 1, last):
            px, py = points[i][1] * scale, points[i][0] * 111320
            t = 0.0 if length == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length))
            distance = math.hypot(px - ax - t * dx, py - ay - t * dy)
            if distance > worst:
                worst, worst_index = distance, i
        if worst > TOLERANCE_M:
            keep[worst_index] = True
            stack.append((first, worst_index))
            stack.append((worst_index, last))
    return [p for p, k in zip(points, keep) if k]


def encode(points):
    """Kódování polyline s přesností 5 desetinných míst (asi 1 m)."""
    out = []
    previous = (0, 0)
    for lat, lon in points:
        current = (round(lat * 1e5), round(lon * 1e5))
        for value, last in zip(current, previous):
            delta = value - last
            delta = ~(delta << 1) if delta < 0 else delta << 1
            while delta >= 0x20:
                out.append(chr((0x20 | (delta & 0x1f)) + 63))
                delta >>= 5
            out.append(chr(delta + 63))
        previous = current
    return ''.join(out)


def read_shapes(archive, wanted):
    encoded = {}
    current, points = None, []

    def finish():
        if current is not None and len(points) >= 2:
            encoded[current] = encode(simplify(points))

    for row in rows(archive, 'shapes.txt'):
        shape_id = row['shape_id']
        if shape_id != current:
            finish()
            current, points = shape_id, []
            if len(encoded) % 5000 == 0 and encoded:
                print(f'  tvarů: {len(encoded)}', flush=True)
        if shape_id in wanted:
            points.append((float(row['shape_pt_lat']), float(row['shape_pt_lon'])))
    finish()
    return encoded


def seconds(text):
    h, m, s = text.split(':')
    return int(h) * 3600 + int(m) * 60 + int(s)


def in_jmk(coord):
    try:
        lat, lon = float(coord[0]), float(coord[1])
    except (TypeError, ValueError):
        return False
    return JMK_BBOX[0] <= lat <= JMK_BBOX[1] and JMK_BBOX[2] <= lon <= JMK_BBOX[3]


def write_realtime(archive, timetable_trips, match_trips, match_head, match_mask, base, out_dir, trip_lines):
    """Jedním průchodem stop_times.txt vytvoří jízdní řády i párovací data.
    timetable_trips: trip_id -> (linka, spoj); match_trips: trip_id -> (linka, spoj).
    trip_lines: trip_id -> linka pro všechny spoje v okně; vrací množinu linek se zastávkou v oblasti IDS JMK."""
    wanted = set(timetable_trips) | set(match_trips)
    names, coords = {}, {}
    for row in rows(archive, 'stops.txt'):
        names[row['stop_id']] = row['stop_name']
        coords[row['stop_id']] = (row['stop_lat'], row['stop_lon'])
    jmk_stops = {sid for sid, coord in coords.items() if in_jmk(coord)}
    jmk_lines = set()
    stops = defaultdict(list)
    for row in rows(archive, 'stop_times.txt'):
        if row['stop_id'] in jmk_stops:
            line = trip_lines.get(row['trip_id'])
            if line:
                jmk_lines.add(line)
        if row['trip_id'] in wanted:
            stops[row['trip_id']].append((
                int(row['stop_sequence']),
                row['arrival_time'],
                row['departure_time'],
                row['stop_id']
            ))

    timetable_dir = os.path.join(out_dir, 'timetables')
    os.makedirs(timetable_dir, exist_ok=True)
    for trip_id, (line, run) in timetable_trips.items():
        payload = [{'name': names.get(sid, sid), 'arr': arr[:5], 'dep': dep[:5]}
                   for _, arr, dep, sid in sorted(stops[trip_id])]
        with open(os.path.join(timetable_dir, f'{line}_{run}.json'), 'w', encoding='utf-8') as handle:
            json.dump(payload, handle, ensure_ascii=False, separators=(',', ':'))
    print(f'Jízdních řádů: {len(timetable_trips)}', flush=True)

    # Párovací data: pro každou linku seznam spojů se zastávkami (čas odjezdu v sekundách + souřadnice)
    by_line = defaultdict(list)
    for trip_id, (line, run) in match_trips.items():
        times, lats, lons, stop_names = [], [], [], []
        for _, _, dep, sid in sorted(stops[trip_id]):
            if sid not in coords:
                continue
            times.append(seconds(dep))
            lats.append(round(float(coords[sid][0]), 5))
            lons.append(round(float(coords[sid][1]), 5))
            stop_names.append(names.get(sid, ''))
        if len(times) >= 2:
            # n = názvy zastávek, aby šlo spoj párovat i podle jména poslední/cílové zastávky
            by_line[line].append({'run': run, 'days': match_mask[(line, run)],
                                  'hs': match_head.get(trip_id, ''), 't': times, 'la': lats, 'lo': lons,
                                  'n': stop_names})
    if by_line:
        match_dir = os.path.join(out_dir, 'match')
        os.makedirs(match_dir, exist_ok=True)
        for line, trips in by_line.items():
            payload = {'base': base.strftime('%Y%m%d'), 'trips': trips}
            with open(os.path.join(match_dir, f'{line}.json'), 'w', encoding='utf-8') as handle:
                json.dump(payload, handle, ensure_ascii=False, separators=(',', ':'))
        print(f'Párovacích linek: {len(by_line)}', flush=True)
    return jmk_lines


def write_jmk_index(lines, short_names, jmk_lines, base, out_dir):
    """match/jmk_lines.json: {"base", "lines": {"<krátké číslo>": {"<linka>": {"<spoj>": maska_dnů}}}}
    – IDS JMK posílá jen krátké číslo linky (a číslo spoje), šestimístnou linku dohledá můstek."""
    index = defaultdict(dict)
    for line in sorted(jmk_lines):
        short = short_names.get(line, '').strip()
        if not short or line not in lines:
            continue
        runs = {}
        for run, variants in lines[line].items():
            mask = 0
            for variant_mask in variants.values():
                mask |= variant_mask
            if mask:
                runs[run] = mask
        if runs:
            index[short][line] = runs
    match_dir = os.path.join(out_dir, 'match')
    os.makedirs(match_dir, exist_ok=True)
    payload = json.dumps({'base': base.strftime('%Y%m%d'), 'lines': index}, separators=(',', ':'))
    with open(os.path.join(match_dir, 'jmk_lines.json'), 'w', encoding='utf-8') as handle:
        handle.write(payload)
    print(f'IDS JMK: {len(jmk_lines)} linek, {len(index)} krátkých čísel, {len(payload) / 1e6:.2f} MB', flush=True)


def main(feed_path, out_dir):
    base = date.today()
    with zipfile.ZipFile(feed_path) as archive:
        masks = service_masks(archive, base)

        lines = defaultdict(lambda: defaultdict(dict))
        wanted = set()
        timetable_trips = {}
        seen_timetables = set()
        match_trips = {}
        match_head = {}
        match_seen = set()
        match_mask = defaultdict(int)
        trip_lines = {}
        route_short = {row['route_id']: row.get('route_short_name', '') for row in rows(archive, 'routes.txt')}
        short_names = {}
        total = 0
        for row in rows(archive, 'trips.txt'):
            total += 1
            mask = masks.get(row['service_id'], 0)
            parts = row['trip_short_name'].split()
            if not mask or len(parts) != 2 or not row['shape_id']:
                continue
            line, run = parts
            trip_lines[row['trip_id']] = line
            short_names.setdefault(line, route_short.get(row['route_id'], ''))
            variants = lines[line][run]
            variants[row['shape_id']] = variants.get(row['shape_id'], 0) | mask
            wanted.add(row['shape_id'])
            if line.startswith(TIMETABLE_LINE_PREFIXES) and (line, run) not in seen_timetables:
                seen_timetables.add((line, run))
                timetable_trips[row['trip_id']] = (line, run)
            if line.startswith(MATCH_LINE_PREFIXES):
                match_mask[(line, run)] |= mask
                if (line, run) not in match_seen:
                    match_seen.add((line, run))
                    match_trips[row['trip_id']] = (line, run)
                    match_head[row['trip_id']] = row.get('trip_headsign', '')
        print(f'Spojů celkem: {total}, linek v okně: {len(lines)}, tvarů: {len(wanted)}', flush=True)

        shapes = read_shapes(archive, wanted)
        jmk_lines = write_realtime(archive, timetable_trips, match_trips, match_head, match_mask, base, out_dir, trip_lines)
        del trip_lines
        write_jmk_index(lines, short_names, jmk_lines, base, out_dir)

    routes_dir = os.path.join(out_dir, 'routes')
    os.makedirs(routes_dir, exist_ok=True)
    total_bytes = 0
    for line, runs in lines.items():
        unique, trips = {}, {}
        for run, variants in runs.items():
            entries = []
            for shape_id, mask in variants.items():
                polyline = shapes.get(shape_id)
                if polyline:
                    entries.append([unique.setdefault(polyline, len(unique)), mask])
            if entries:
                trips[run] = entries
        if not trips:
            continue
        payload = json.dumps({'base': base.strftime('%Y%m%d'), 'shapes': list(unique), 'trips': trips},
                             separators=(',', ':'))
        with open(os.path.join(routes_dir, f'{line}.json'), 'w', encoding='utf-8') as handle:
            handle.write(payload)
        total_bytes += len(payload)
    print(f'Souborů: {len(os.listdir(routes_dir))}, celkem {total_bytes / 1e6:.1f} MB', flush=True)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
