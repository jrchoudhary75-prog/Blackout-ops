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
- Lobby/queue ka `Multiplayer` button ab **Offline** hai (ye lobby khud multiplayer hai):
  dabane par queue/socket band, chip `OFFLINE · SINGLE PLAYER`, right panel me practice note;
  wapas online lane ke liye wahi button `Go Online` ban jata hai. Online matchmaking ka button
  right panel me **FIND MATCH** hai.
- Purana alag **MULTIPLAYER modal** hata diya gaya hai. Ab lobby deck hi sab kuch hai:
  RANKED/CASUAL toggle, **MATCH MODE** sheet (1V1 / TDM / Battle Royale), **FIND MATCH** queue,
  aur **FRIENDS** sheet (UID copy, friend search/add, list, requests, invite).
