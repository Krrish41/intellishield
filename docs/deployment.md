# Putting IntelliShield in front of your own server

The demo in `docker-compose.yml` protects a small shop. For a real server you need the proxy and the model worker, not the shop and not the simulator.

I have run this setup only with containers on one computer, not on a public server.

## 1. Start the model worker

```bash
docker compose build
docker network create shield
docker run -d --name shield-worker --network shield intellishield-services \
  python -m ml_engine.worker --host 0.0.0.0
```

The proxy also runs without it. Then only the fixed rules decide.

## 2. Start the proxy

Replace the address after `INTELLISHIELD_UPSTREAM` with your server. Only `http://` works, so the server should be on the same machine or in the same private network.

```bash
docker run -d --name shield --network shield \
  -p 8080:8080 -p 127.0.0.1:8081:8081 \
  -e INTELLISHIELD_ADMIN_BIND=0.0.0.0:8081 \
  -e INTELLISHIELD_UPSTREAM=http://my-server:3000 \
  -e INTELLISHIELD_ML_WORKER=http://shield-worker:5001 \
  intellishield-proxy intellishield-proxy --burst 200 --refill 50
```

Port 8081 shows client addresses and has no login. `127.0.0.1:` in front of it keeps it on this computer. To look at it from elsewhere, use a tunnel: `ssh -L 8081:127.0.0.1:8081 user@server`, then open `http://localhost:8081/dashboard/`.

## 3. Add HTTPS

IntelliShield speaks plain HTTP/1.1. Put Caddy, NGINX or your provider's load balancer in front of it for HTTPS. That machine then is the only client the proxy sees, so it has to pass on the visitor's address and be named as trusted:

```bash
-e INTELLISHIELD_TRUSTED_PROXIES=10.0.0.5
```

Two mistakes to avoid:

- Without this setting all visitors share one rate limit and get blocked together.
- With a range that is too wide, such as `0.0.0.0/0`, every client can choose its address in `X-Forwarded-For` and escape each block.

Docker Desktop on Windows and macOS replaces the address of outside clients with its own. There the proxy cannot tell visitors apart, so use Linux for anything public.

## 4. Choose the limits

`--burst` is how many requests a normal client may send at once, `--refill` how many per second after that. The defaults, 200 and 50, were chosen so that an office of 40 people behind one address is not refused in the generated test traffic. A site whose pages load many files needs more.

Watch the console for a day before you rely on it. If normal visitors show up as "Slowed down", raise the limits.

All options: `docker run --rm intellishield-proxy intellishield-proxy --help`

## 5. Stop it

`docker stop shield` lets open requests finish for up to ten seconds. Blocks and counters are only in memory and are gone afterwards.
