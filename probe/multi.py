import socket, ssl, time, urllib.request
for host in ('provoz.kr-ustecky.cz', 'www.kr-ustecky.cz', 'kr-ustecky.cz'):
    try:
        ips = sorted({a[4][0] for a in socket.getaddrinfo(host, 443, socket.AF_INET)})
    except Exception as e:
        print('PG', host, 'DNS ERR', e); continue
    for ip in ips:
        for port in (443, 80):
            t = time.time()
            try:
                s = socket.create_connection((ip, port), timeout=10); s.close()
                print('PG', host, ip, port, 'TCP OK', round(time.time() - t, 2), 's')
            except Exception as e:
                print('PG', host, ip, port, 'TCP', type(e).__name__, round(time.time() - t, 1), 's')
for url in ('https://www.kr-ustecky.cz/', 'https://provoz.kr-ustecky.cz/TMD/'):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={'user-agent': 'Mozilla/5.0'}), timeout=20) as r:
            print('PG GET', url, r.status)
    except Exception as e:
        print('PG GET', url, 'ERR', e)
