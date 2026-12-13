# Firebase setup — Google login + Firestore

Isse rank, UID, level, coins aur friend list tumhare Google account ke saath
Firestore me save hoti hai. **Sabse important:** saara read/write server karta hai
(service account se), browser se nahi — isliye koi rank edit nahi kar sakta.

## 1. Firebase project
1. https://console.firebase.google.com → **Add project** (naam jaise `blackout-ops`).
2. Project ke andar **Firestore Database** → *Create database* → **Production mode** →
   location `asia-south1` (Mumbai, Delhi ke sabse kareeb).
3. **Build → Authentication → Get started → Sign-in method → Google → Enable**
   (Firebase project ka default support email daal do).

## 2. Google Client ID (public value)
1. https://console.cloud.google.com → wahi project → **APIs & Services → OAuth consent screen**
   → *External* → app naam + support email bharo → Save.
2. **Credentials → Create credentials → OAuth client ID → Web application**.
3. **Authorized JavaScript origins** me apna game URL daalo, jaise
   `https://blackout-mp.onrender.com` (aur local test ke liye `http://localhost:8080`).
4. Client ID copy karo — ye public hai, `GOOGLE_CLIENT_ID` env var me jayega.

## 3. Service account (secret — sirf server par)
1. Cloud Console → **IAM & Admin → Service Accounts → Create service account**
   naam `blackout-server` → Create.
2. Us account ko role do: **Cloud Datastore User** (Firestore read/write).
3. Service account → **Keys → Add key → JSON** → file download hogi.
4. Us JSON ka poora content `FIREBASE_SERVICE_ACCOUNT` env var me daalo
   (Railway/Render dashboard → Environment). **Chat me ya repo me kabhi nahi.**

## 4. Firestore rules
`firestore.rules` (project root me hai) deploy karo taaki client ke liye sab band rahe:

```sh
firebase deploy --only firestore:rules
```

Ya Console → Firestore → **Rules** me file ka content paste → Publish.
(client direct access nahi karta, isliye `allow read, write: if false` hi sahi hai.)

## 5. Env vars
| Variable | Kya | Secret? |
|---|---|---|
| `GOOGLE_CLIENT_ID` | OAuth Web client ID | Nahi (public) |
| `FIREBASE_SERVICE_ACCOUNT` | service account JSON (poora content) | **Haan** |
| `FIREBASE_PROJECT_ID` | optional, JSON se auto | Nahi |
| `MP_STORE` | `firestore` (default auto-detect) | Nahi |
| `MP_ALLOW_GUEST` | `0` = sirf Google login, `1` (default) = guest bhi | Nahi |

Local test:
```sh
cd mp-server
GOOGLE_CLIENT_ID=xxx.apps.googleusercontent.com \
FIREBASE_SERVICE_ACCOUNT="$(cat ~/blackout-key.json)" \
MP_STORE=firestore node server.js
```
Startup log me `Store : firestore (...)` aur `Google : login ON` dikhna chahiye.

## Data model
```
players/{uid}   { pid, name, googleSub, xp, coins, rp, wins, losses, kills, matches,
                  rankedWins, rankedLosses, friends:[uid...], createdAt, updatedAt }
google/{sub}    { pid }        // ek Google account = ek permanent 10-digit UID
```
- UID pehli login par banti hai aur phir kabhi nahi badalti.
- Friend list `players/{uid}.friends` me rehti hai; online/offline presence live hai.
- Friend requests memory me rehti hain (7 din TTL) — match history jaisi cheezein
  permanent chahiye to naya collection bana sakte hain.

## Bina setup ke kya hota hai
- Service account na ho → server local JSON (`mp-server/data/profiles.json`) par chalta hai,
  login screen nahi aati, guest UID se game chalta rehta hai.
- Isliye game kabhi login ki wajah se band nahi hota; Firestore add karte hi
  wahi data account ke saath judne lagta hai.

## Live test
1. Firestore me login karke ek match khelo → Console → `players/{uid}` me `rp`/`xp` badle hue dikhna chahiye.
2. Doosre phone/browser par **wahi Google account** → wahi UID, wahi rank.
3. Ek match ke baad rank badla → end screen par RP delta aur naya rank.
