# BLACKOUT ko Railway par LIVE karo (2 minute)

> **Region sabse important hai:** Deploy karte time region **Asia Southeast / India**
> hi select karna. US/EU liya to ping wahi 200ms+ rahega — pura point hi khatm.

## Steps

1. **railway.app** par jao → **Login with GitHub** (account nahi hai to pehle GitHub bana lo, free hai).
2. **New Project → Deploy from GitHub repo →** apni `blackout-ops` repo select karo.
   - Repo nahi hai? Is workspace ka ZIP download karo (upar-right **+ → Download source**)
     aur GitHub par nayi repo bana ke saari files upload kar do.
3. Railway khud `railway.toml` + `mp-server/Dockerfile` dekh ke build karega (kuch setting nahi chahiye).
4. **Settings → Networking → Generate Domain** dabao. Tumhe kuch aisa milega:
   `blackout-production-xxxx.up.railway.app`
5. Ussi page par **Region** me **Asia Southeast (Singapore)** ya **India** jo available ho, wahi rakho.
   (Agar region deploy ke baad badalna pade to service restart ho jata hai — pehle hi sahi select kar lena.)

## Game me connect karo

Game kholo → Multiplayer → **SERVER** wale box me ye daalo (ek baar likhoge to save ho jayega):

```
wss://blackout-production-xxxx.up.railway.app
```

> `https://` nahi, **`wss://`** likhna. `ws://` (bina s) mobile/browser block kar dega.

Phir **Find Match** dabao — dusra dost bhi same SERVER URL daal ke queue karega, match shuru.

## Ping check

Match me top-left **PING badge** dekho:
- 🟢 **< 80ms** — Delhi server sahi kaam kar raha hai
- 🔴 **> 180ms** — region galat select hua hai, Settings se **Asia/India** kar do

## Agar deploy fail ho

- **Logs** tab me dekho — aam taur par "listening" line aani chahiye: `BLACKOUT multiplayer server running`.
- Healthcheck path `/` hai, game HTML root par hi serve hota hai.
- Railway **PORT** environment variable khud deta hai — code use kar leta hai, tumhe kuch set nahi karna.

## Cost

Railway ka free trial credits milte hain, uske baad hobby plan ~$5/mo se shuru hota hai.
Test ke liye free credits kaafi hain.
