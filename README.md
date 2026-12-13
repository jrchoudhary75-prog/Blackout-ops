# Blackout-ops
## Ranked / Casual (multiplayer progression)
- Multiplayer screen par **RANKED / CASUAL** toggle hai. Ranked default hai.
- **Ranked**: RP band ke players se pairing, jeet par RP +, haar par − (leave/forfeit par bhi −8),
  teams RP se balanced. XP + coins zyada.
- **Casual**: RP kabhi nahi badalti, XP/coins kam. Friend/invite lobby hamesha casual hoti hai.
- Rank tiers: BRONZE → SILVER → GOLD → PLATINUM → DIAMOND → MASTER → LEGEND.
- Sab calculation **server-side** hai; client sirf dikhata hai. End screen par RP delta, rank change,
  XP, coins aur progress bar aate hain.
- Data: `mp-server/data/profiles.json` (deploy par persistent disk chahiye — dekho RENDER-DEPLOY.md).

## Google login + Firestore
- Pehli baar game kholne par **Google sign-in** (Google Identity Services) — Guest ka option bhi hai.
- Server ID token verify karta hai (Google public keys), phir ek permanent 10-digit UID deta hai.
- Rank, XP, coins, level aur friend list **Firestore** me: `players/{uid}` (+ `google/{sub}` mapping).
- Browser Firestore ko direct touch nahi karta; saara read/write server service account se karta hai,
  isliye rank/XP edit nahi ho sakte. Setup: [SETUP-FIREBASE.md](SETUP-FIREBASE.md).
- Service account na ho to game local JSON par guest mode me chalta rehta hai.

## Lobby (landscape command deck)
- Game khulte hi **landscape** lobby: peeche asli engine ka **bots-only demo firefight** chalta hai
  (camera action follow karti hai, player spawn nahi hota, koi control/HUD nahi dikhta).
- Layout: top par profile + level/XP, credits/gems, mail/settings/fullscreen — beech me saaf gameplay —
  left icon rail (store, operator, arsenal, inventory, events, missions) — right me practice mode,
  online ranked/casual queue aur arena — neeche bank, daily, Deploy, ranks, options.
- Icons **lucide-static** (ISC) se: `assets/icons/*.svg` + inline sprite (runtime par internet nahi chahiye).
- **Gems sirf real money se**: daily, match ya level-up se gems nahi milte. Store me top-up
  button abhi sirf batata hai ki payment gateway jodna baaki hai (koi charge nahi hota).
- **Store asli hai (gems)**: featured unlocks gems se seedha unlock hote hain. Price aur ownership
  **server** tay karta hai (`mp-server/store.json`, `tools/gen-store.py` se HTML ke WEAPONS se banti hai),
  isliye client se price badal ke sasta kharidna nahi chalta. Kharida weapon Armory me EQUIP ke liye aa jata hai.
- Kharidari `players/{uid}.weapons` me save hoti hai — naye device/reload par wapas milti hai.
- Events/missions/bank panels abhi **UI preview** hain (koi charge/claim nahi hota).
- **Daily reward asli hai**: 7-din cycle sirf credits (100, 125, 150, 175, 200, 250, day 7 par 400).
  Har UTC din ek claim, streak toota to D1 se shuru — reward **server** deta hai, isliye refresh ya
  duplicate claim se extra currency nahi milti. Claim ke baad credits/gems lobby wallet me turant sync.
- Chhoti landscape (568x320) par rail 2-column ho jata hai; portrait me rail/right panel chhup jate hain
  aur rotate hint aata hai.
- **Landscape-only app:** pehla tap par fullscreen + landscape lock lagta hai aur lobby se match tak bana rehta
  hai (match khatm hone par bhi portrait me wapas nahi jata). iPhone/desktop par lock support nahi to rotate hint.
- Lobby/queue ka `Multiplayer` button ab **Offline** hai (ye lobby khud multiplayer hai):
  dabane par queue/socket band, chip `OFFLINE · SINGLE PLAYER`, right panel me practice note;
  wapas online lane ke liye wahi button `Go Online` ban jata hai. Online matchmaking ka button
  right panel me **FIND MATCH** hai.
- Purana alag **MULTIPLAYER modal** hata diya gaya hai. Ab lobby deck hi sab kuch hai:
  RANKED/CASUAL toggle, **MATCH MODE** sheet (1V1 / TDM / Battle Royale), **FIND MATCH** queue,
  aur **FRIENDS** sheet (UID copy, friend search/add, list, requests, invite).

## Lobby: online vs offline
- Online lobby sirf multiplayer dikhata hai: RANKED/CASUAL, MATCH MODE, FIND MATCH, squad.
- **Offline stage selection (PRACTICE MODE, ARENA map aur DEPLOY) sirf OFFLINE state me aata hai** —
  online me wo chhup jata hai, aur note batata hai ki arena server chunta hai.
  Bottom ke "Offline / Go Online" button se hi practice mode milta hai.

## Friends (cloud authoritative)
- UID cloud se aati hai: server device key (localStorage `blackout_device`) se wahi 10-digit UID wapas deta hai.
  Doosri device us UID ko claim nahi kar sakti; client sirf UID dikhata/copy karta hai.
- Search cloud profiles par chalta hai, isliye **offline player bhi** naam + "Offline" ke saath milta hai.
- Offline ko bheji request server par save hoti hai (profile me `pendingFriends`), server restart ke baad bhi zinda;
  wo online aate hi REQUESTS me Accept dikhta hai, accept par dono taraf friend list cloud me likhi jati hai.
- Decline bhi persist hota hai. "Requested / Pending" state sender ko dikhta hai.

## Mic
- Match ke andar WebRTC voice: 1v1 -> opponent, TDM -> sirf teammates (server-enforced), BR -> sab.
- Text chat sirf pre-match lobby me.
- Mic na chale to app khud wajah batata hai: HTTPS na ho, permission block ho, mic na mile, ya mic busy ho.
  Permission block hone par agla tap phir se try karta hai (browser me allow karne ke baad turant chalu).

## Install / Add to Home Screen (iPhone ke liye zaroori)
- `manifest.webmanifest` (landscape + fullscreen) aur `icon.svg` ship hote hain, isliye Chrome/Android par
  "Install app" aur iPhone Safari par Share → **Add to Home Screen** se bina URL bar wala app banta hai.
- iPhone Safari me Fullscreen API aur orientation lock nahi hote — wahan rotate hint + Add to Home Screen
  ka raasta dikhaya jata hai. Portrait lobby me hint chhota bottom banner hota hai, lobby dhaki nahi rehti.
