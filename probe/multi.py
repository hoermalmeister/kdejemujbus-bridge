import json, socket, time, urllib.request
B = 'https://grapp-bridge-production.up.railway.app'
try:
    with urllib.request.urlopen(B + '/dpmj', timeout=40) as r: print('PG bridge', r.status, r.read()[:200])
except urllib.error.HTTPError as e: print('PG bridge', e.code, e.read()[:300])
host = 'gis.jihlava-city.cz'
for ip in sorted({a[4][0] for a in socket.getaddrinfo(host, 443, socket.AF_INET)}):
    for port in (443, 80):
        t = time.time()
        try: socket.create_connection((ip, port), timeout=10).close(); print('PG TCP', ip, port, 'OK', round(time.time() - t, 2))
        except Exception as e: print('PG TCP', ip, port, type(e).__name__)
U = 'https://gis.jihlava-city.cz/server1/rest/services/verejnost/Ji_MHD_aktualni/MapServer/50/query?where=objectid%3E0&outFields=*&f=json'
try:
    with urllib.request.urlopen(urllib.request.Request(U, headers={'user-agent': 'Mozilla/5.0'}), timeout=30) as r:
        d = json.loads(r.read()); print('PG přímo', r.status, 'features', len(d.get('features', [])), str(d)[:300] if not d.get('features') else '')
except urllib.error.HTTPError as e: print('PG přímo HTTP', e.code, e.read()[:300])
except Exception as e: print('PG přímo ERR', e)
for u in ('https://gis.jihlava-city.cz/server1/rest/services/verejnost?f=json', 'https://www.jihlava.cz/'):
    try:
        with urllib.request.urlopen(urllib.request.Request(u, headers={'user-agent': 'Mozilla/5.0'}), timeout=20) as r: print('PG GET', u, r.status, r.read()[:150])
    except Exception as e: print('PG GET', u, 'ERR', e)
