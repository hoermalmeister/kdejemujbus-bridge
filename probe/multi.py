import json, urllib.request, http.cookiejar
U = 'https://provoz.kr-ustecky.cz/TMD'
def bridge():
    try:
        with urllib.request.urlopen('https://grapp-bridge-production.up.railway.app/duk', timeout=40) as r:
            print('PG bridge', r.status, r.read()[:200])
    except urllib.error.HTTPError as e:
        print('PG bridge', e.code, e.read()[:300])
bridge()
base = {"Reload": False, "ShowMissingRides": True, "ShowVhcMarkersMinimized": True, "ShowVhcMarkersOwnColored": False, "SifterCarrierIDs": "", "SifterProviderIDs": ""}
H = {'accept': 'application/json, text/javascript, */*; q=0.01', 'content-type': 'application/json; charset=UTF-8',
     'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
     'origin': 'https://provoz.kr-ustecky.cz', 'referer': U}
def post(name, body, headers, opener=None):
    req = urllib.request.Request(U + '/API/Map/GetVhcMarkers', data=json.dumps(body).encode(), headers=headers, method='POST')
    try:
        with (opener or urllib.request.build_opener()).open(req, timeout=40) as r:
            raw = r.read()
            try: n = len(json.loads(raw).get('ItemL', []))
            except Exception: n = 'nejde parsovat'
            print('PG', name, r.status, 'ItemL', n, raw[:120])
    except urllib.error.HTTPError as e:
        print('PG', name, 'HTTP', e.code, e.read()[:300])
    except Exception as e:
        print('PG', name, 'ERR', e)
post('současný', base, H)
post('+MapZoomLevel', {**base, "MapZoomLevel": 10}, H)
xh = {**H, 'x-requested-with': 'XMLHttpRequest', 'referer': U + '/Map/1/2'}
post('+zoom+xhr+referer', {**base, "MapZoomLevel": 10}, xh)
jar = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
try:
    with op.open(urllib.request.Request(U + '/Map/1/2', headers={'user-agent': H['user-agent']}), timeout=40) as r:
        print('PG stránka', r.status, [c.name for c in jar])
except Exception as e:
    print('PG stránka ERR', e)
post('+cookie', {**base, "MapZoomLevel": 10}, xh, op)
post('cookie bez zoom', base, xh, op)
