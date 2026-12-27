import json, urllib.request, collections, csv, io, zipfile, re
def get(u):
    with urllib.request.urlopen(urllib.request.Request(u, headers={'user-agent': 'probe'}), timeout=40) as r: return json.loads(r.read())
d = get('https://tabule.portabo.cz/api/v1-tabule/cis/GetTraffic/0')
vl = d.get('VehicleList', [])
print('PG keys', sorted(vl[0].keys()) if vl else None, 'count', len(vl))
pref = collections.Counter(str(v.get('CISLineID'))[:3] for v in vl)
print('PG prefixy', pref.most_common(40))
print('PG bez CIS', sum(1 for v in vl if not re.fullmatch(r'\d{6}', str(v.get('CISLineID')))))
for v in vl[:3]: print('PG ukázka', json.dumps(v, ensure_ascii=False)[:400])
print('PG LineID ukázka mimo 595/585', collections.Counter(str(v.get('LineID')) for v in vl if not str(v.get('CISLineID')).startswith(('595', '585'))).most_common(30))
print('PG duplicitní ID', len(vl) - len({v.get('ID') for v in vl}))
print('PG bez polohy', sum(1 for v in vl if not v.get('Latitude')))
# kolik spojů má odpovídající trip v GTFS
z = zipfile.ZipFile('feed.zip'); runs = collections.defaultdict(set)
with z.open('trips.txt') as f:
    for t in csv.DictReader(io.TextIOWrapper(f, 'utf-8-sig')):
        p = (t.get('trip_short_name') or '').split()
        if len(p) == 2: runs[p[0]].add(p[1])
c = collections.Counter()
for v in vl:
    cis = str(v.get('CISLineID'))
    if cis.startswith(('595', '585')): continue
    c[str(v.get('RouteID')) in runs.get(cis, ())] += 1
print('PG spoj v GTFS (mimo MHD ÚL/TP)', c.most_common())
# porovnání s DÚK feedem uživatele: linky 492, 486, 529, 733, 458, 484
print('PG DÚK linky v Portabu', {l: [(v.get('CISLineID'), v.get('RouteID')) for v in vl if str(v.get('LineID')) == l][:4] for l in ('492', '486', '529', '733', '458', '484', '415', '400')})
