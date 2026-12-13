# BLACKOUT ko Render par LIVE karo (2 minute)

> **Region sabse important hai:** Render par region **Singapore** hi select karna.
> US/EU liya to ping wahi 200ms+ rahega — pura point hi khatm.

## Steps

1. **render.com** par jao → **Login with GitHub** (account nahi hai to pehle GitHub bana lo, free hai).
2. **New → Blueprint** dabao → apni `blackout-ops` repo select karo.
   - Render `render.yaml` khud padh lega (Dockerfile path, region Singapore, PORT auto).
   - Blueprint use nahi karna hai to: **New → Web Service → Build from Dockerfile**,
     Dockerfile path `mp-server/Dockerfile`, region **Singapore**.
3. Deploy hone ke baad URL milega, kuch aisa: `https://blackout-mp.onrender.com`

## Game me connect karo

Game kholo → Multiplayer. SERVER URL ab hidden hai, purana save kiya hua (`blackout_server`)
hi use hota hai. Naya Render URL set karne ke liye:

- Browser DevTools (F12) → Console me ye chalao, phir game refresh karo:
  ```js
  localStorage.setItem('blackout_server','wss://blackout-mp.onrender.com')
  ```
- Ya pehle se koi `wss://` URL save hai to wahi chalega — bas Render wala daal dena.

> `wss://` hi likhna, `https://` nahi.

## Free plan ki limit

Render free web service **15 minute idle ke baad so jati hai** — pehla match
thoda slow (30–60s wake) hoga, uske baad sahi. Test ke liye theek hai.
Hamesha ON chahiye to paid plan (~$7/mo) ya Railway hobby lo.

## Ping check

Match me top-left **PING badge** dekho:
- 🟢 **< 80ms** — Singapore server sahi kaam kar raha hai
- 🔴 **> 180ms** — region galat select hua hai, Render Settings se **Singapore** kar do

## Agar deploy fail ho

- **Logs** tab me dekho — ye line aani chahiye: `BLACKOUT multiplayer server running`
- Healthcheck path `/` hai, game HTML root par hi serve hota hai.
- Render **PORT** env khud deta hai — code use kar leta hai, kuch set nahi karna.

## Ranked profile data (XP / coins / RP) — zaroori
Rank aur progression server par `MP_DATA_FILE` me save hoti hai (default `mp-server/data/profiles.json`).

- **Persistent disk ke bina** har redeploy/restart par rank reset ho jayegi (free plan par disk nahi hoti).
- Render par: service → **Disks** → Add Disk, mount path `/data`, size 1 GB.
- Phir Environment me add karo: `MP_DATA_FILE=/data/profiles.json`
- Railway par: Volume add karo (mount `/data`) aur wahi env var set karo.
- Pehli baar `profiles.json` apne aap ban jayegi; backup ke liye us file ko copy kar lena.

Tuning (optional env): `MP_RP_START`, `MP_RANK_BAND`, `MP_RANK_WIDEN_MS`, `MP_XP_LEVEL`, `MP_REJOIN_MS`.
