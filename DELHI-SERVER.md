# BLACKOUT — Delhi server setup

Ping kam karne ke liye server **Delhi/India region** me hona chahiye.
Code khud location nahi badalta — host choose karte time region **Delhi (India)** select karo.
India se test pings: ~5–30ms. Dusre desh se: 100–250ms+ (wahi purana lag).

## Option A — Docker VPS (sabse control, ~₹400–600/mo)
1. VPS kharido jiska region **Delhi / Mumbai / India** ho (Hetzner Mumbai, DigitalOcean Bangalore, ya Lightsail Mumbai).
2. Server par Docker install karo, project copy karo.
3. Chalao:
   ```sh
   cd mp-server && docker compose up -d --build
   ```
4. Game URL: `http://<VPS-IP>:8080/` — friends ko yahi URL bhejo.
   Game me **SERVER** field me `ws://<VPS-IP>:8080` daal do (ek baar save ho jata hai).

## Option B — Railway / Render (asani se, region select karke)
1. Railway par naya project banao, repo connect karo.
2. **Region: Asia Southeast / India jo mile wahi select karo** (Delhi exact na bhi mile to paas wala India/Singapore hi lo — US/EU bilkul mat lena).
3. Build: `mp-server/Dockerfile` use hoga (context = project root).
4. Public URL milega — game me SERVER field me `wss://<your-app>.up.railway.app` daal do.

## Option C — Freecode Publish (sirf test ke liye)
Upar-right **+ → Publish** se site public ho jayegi, lekin ye static hosting hai —
**multiplayer WebSocket server isse nahi chalta.** Real match ke liye Option A/B hi chahiye.

## Ping check
Game ke andar top-left **PING badge** dekho:
- 🟢 < 80ms — badhiya
- 🟡 80–180ms — theek-thaak
- 🔴 > 180ms — server door hai

## Local test (apne computer par)
```sh
cd mp-server && npm install && npm start   # http://localhost:8080
```
