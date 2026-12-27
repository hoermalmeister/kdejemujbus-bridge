import json, urllib.request, collections
def get(u):
    with urllib.request.urlopen(urllib.request.Request(u, headers={'user-agent': 'probe'}), timeout=40) as r: return r.status, json.loads(r.read())
B = 'https://grapp-bridge-production.up.railway.app'
st, d = get(B + '/duk/portabo')
print('PG /duk/portabo', st, len(d), 's CIS', sum(1 for v in d if v.get('cis')), 'se spojem', sum(1 for v in d if v.get('spoj')), 'prefixy', collections.Counter(str(v.get('cis'))[:3] for v in d).most_common(8))
print('PG ukázka', json.dumps(d[0], ensure_ascii=False)[:300] if d else None)
ok = miss = 0
for v in [v for v in d if v.get('cis') and v.get('spoj')][:25]:
    try:
        with urllib.request.urlopen(f"https://hoermalmeister.github.io/kdejemujbus-bridge/timetables/{v['cis']}_{v['spoj']}.json", timeout=20) as r: ok += 1
    except Exception: miss += 1
print('PG jízdní řády na Pages: je', ok, 'chybí', miss)
for ep in ('/dpmul', '/mdt'):
    st, x = get(B + ep); print('PG', ep, st, len(x))
