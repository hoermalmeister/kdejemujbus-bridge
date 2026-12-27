import urllib.request
for p in ('/relay/status', '/dpmj', '/dpkv/status'):
    try:
        with urllib.request.urlopen('https://grapp-bridge-production.up.railway.app' + p, timeout=40) as r: print('PG', p, r.status, r.read()[:300])
    except urllib.error.HTTPError as e: print('PG', p, e.code, e.read()[:300])
