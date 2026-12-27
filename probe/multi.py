import socket, time
hosts = ['gis.jihlava-city.cz', 'provoz.kr-ustecky.cz', 'www.cesnet.cz', 'www.vut.cz', 'www.muni.cz', 'www.cuni.cz', 'www.jihlava.cz', 'www.kr-vysocina.cz', 'mapavdv.kr-vysocina.cz', 'tabule.portabo.cz', 'dopravniportal.dpkv.cz']
for h in hosts:
    try: ip = socket.getaddrinfo(h, 443, socket.AF_INET)[0][4][0]
    except Exception as e: print('PG', h, 'DNS', e); continue
    t = time.time()
    try: socket.create_connection((ip, 443), timeout=8).close(); print('PG', h, ip, 'OK', round(time.time() - t, 2))
    except Exception as e: print('PG', h, ip, type(e).__name__)
