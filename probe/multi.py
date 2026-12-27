import json, urllib.request, collections, re
def get(u):
    with urllib.request.urlopen(urllib.request.Request(u, headers={'user-agent': 'probe'}), timeout=40) as r: return json.loads(r.read())
d = get('https://grapp-bridge-production.up.railway.app/vdv')
items = d if isinstance(d, list) else next((v for v in d.values() if isinstance(v, list)), [])
print('PG VDV typ', type(d).__name__, 'počet', len(items), 'klíče', sorted(items[0].keys())[:30] if items and isinstance(items[0], dict) else str(items[:1])[:200])
txt = json.dumps(items, ensure_ascii=False)
print('PG zmínek 765', len(re.findall(r'765\d{3}', txt)), 'Jihlav', txt.count('Jihlav'), 'DPMJ', txt.count('DPMJ'), 'Dopravní podnik města Jihlavy', txt.count('Dopravní podnik města Jihlav'))
for it in items:
    s = json.dumps(it, ensure_ascii=False)
    if re.search(r'765\d{3}|DPMJ|podnik města Jihlav', s): print('PG ukázka', s[:300]); break
