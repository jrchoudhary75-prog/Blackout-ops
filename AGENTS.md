# BLACKOUT — project notes

## Run / preview
- Preview command: `cd mp-server && PORT=$PORT node server.js` (game HTML parent folder se serve hota hai, root `/`).
- Single-file game: `topdown-shooter.html` (CSS responsive block style ke end me, ek hi `<script>`).
- `node --check` ke liye scripts ko extract karke check karo (`/tmp/check.js`).

## Controls
- Floating joystick: left half me jahan touch, wahin base banta hai; tuche release par gayab.
  - `mvStartFrom/mvMove/mvStop`, block list `MV_BLOCK_SEL` + `MV_HUD_SEL` (UI par touch se stick nahi khulta).
  - Idle hint `#mvHint` bottom-left (pointer-events:none, isliye touch accept karta hai).
  - Movement origin-based (edge par base clamp hone se direction bias nahi hota), linear analog curve.
  - `#moveStick` fixed + `pointer-events:none`, `z-index:32` (touch 30 < stick 32 < hurt 35).

## Voice (mic)
- WebRTC P2P, server sirf `voiceSignal` relay; HTTPS zaroori (local http par mic permission fail).
- Sirf chhota `MP_PID` offer karta hai (`voiceShouldOffer`) — glare guard.
- Offerer silent AudioContext track se transceiver banata hai; answerer remote offer ka transceiver `sendrecv` karta hai.
- Mic toggle = `replaceTrack` (koi renegotiation nahi).

## Tests (Playwright, chromium-headless-shell)
- `/tmp/joytest.js` (60), `/tmp/joyanalog.js` (12), `/tmp/layouttest.js` (209), `/tmp/screentest.js` (210),
  `/tmp/functest.js` (20), `/tmp/icontest.js` (34), `/tmp/nettest.js` (17), `/tmp/micuicheck.js` (16), `/tmp/mpvoicetest.js` (67).
- Diagnostic hooks (read-only): `window.__BLACKOUT()`, `window.__BLACKOUT_AUDIO()`.

## Roadmap direction (user ne bataya, abhi implement nahi karna)
- Asli game = Multiplayer. Offline sirf alternative/practice option hai.
- Progression (XP, coins, rank: bronze → silver → …) multiplayer se milega.
- Isliye progression server-authoritative honi chahiye (offline se XP/coins nahi).

## Ranked system (implemented)
- Queue keys: `mode:r` / `mode:c` (`qkey`); ranked pairing RP band (`MP_RANK_BAND`) + widen (`MP_RANK_WIDEN_MS`).
- `settleMatch()` server-side: RP (Elo for TDM/duel, placement for BR), XP, coins, rank/level snapshots -> `matchEnd.result`.
- Forfeit (rejoin window khatam) par `applyForfeit()`: RP -8 + loss.
- Profiles: `mp-server/data/profiles.json` (`MP_DATA_FILE`), atomic write, `.gitignore` me. Deploy par persistent disk chahiye.
- Client: `mpQueueRanked` (default true), `mpSetKind`, `mpRenderRankCard`, `mpShowResult`; friend lobby = casual.

## Google login + Firestore (implemented)
- `mp-server/auth.js` ID token verify (RS256 + JWKS, issuer/aud/exp checks), JWKS URL `MP_GOOGLE_JWKS` se override.
- `mp-server/firestore.js` REST client: service account JWT -> token, PATCH+updateMask, `FIRESTORE_EMULATOR_HOST` support.
- `MP_STORE=firestore` auto jab service account mile; warna local JSON (guest) — game kabhi boot fail nahi karta.
- Firestore docs: `players/{uid}` (profile + friends[]), `google/{sub}` -> pid.
- Client: `Auth` object, `#loginScreen`, GIS button, `mpHello()` token ke saath; `welcome` se pid+name sync.
- Tests: `tools/mock-firebase.js` (mock Firestore + local RSA JWKS), `tools/login-ui-test.js`; server suite `/tmp/authtest.js`.

## Landscape lobby + demo (implemented)
- `#lobby` full-viewport transparent deck; `#game` canvas peeche live rehta hai. `body.menuMode` HUD/touch/mvHint hide karta hai.
- `DEMO` state: `demoStart/demoStop/demoSync` + `loop()` ka alag branch (`demoTick` 60Hz, draw ~40fps).
  Player spawn nahi (`P.alive=false`), TDM bots dono teams, camera hot firefight ko follow karta hai, Snd master 0.
- `render()` demo me camera clamp + full-viewport ambient light; player sprite/flashlight skip; `updateWorld` pickups/win skip.
- Icons: `assets/icons/*.svg` (lucide-static 1.91.0) + inline `<symbol id="i-*">` sprite `<body>` ke shuru me.
- Lobby rail/footer buttons `[data-lb]` → `lbLobbySheet()` info sheets (preview-only). `lbKindSeg` → `mpSetKind`, `renderLobbyMeta` level/XP/gems/tag sync.
- Demo chuni hui arena par chalta hai: `DEMO.sig = selectedMode:selectedMap`; `renderLobby()` me sig badle to `demoStart(true)`.
- Tests: `tools/lobby-demo-test.js`, `tools/lobby-layout-test.js`, `tools/lobby-mapsync-test.js` (ZIP se excluded).

## Daily rewards (server-authoritative)
- Server: `clockMs()` (test ke liye `MP_CLOCK_OFFSET_MS`), `dayKey()` UTC, `DAILY_REWARDS[7]`, `dailyState()`, `claimDaily()`.
- Profile fields: `gems`, `dailyStreak`, `dailyLast` (persist + Firestore doc me bhi).
- Wire: client `claimDaily` bhejta hai; server `{t:'daily', ok, day, reward, credits, gems, daily, profile}` deta hai.
- Client: `#lbDailyClaim` sticky button, `lbClaimDaily` / `lbDailyResult`, `lbDailyPending` welcome ke baad auto-send.
- Tests: `tools/daily-test.js` (server 10), `tools/daily-ui-test.js` (browser 11); dono ZIP se excluded.
- Streak gap: last claim 2 din se purana ho to streak 1 se reset. Ek UTC din me sirf ek claim.

## Weapon store (server-authoritative)
- Catalog: `mp-server/store.json` (`{version, items:[{id,name,cat,tier,price,gems}]}`) — source of truth HTML `WEAPONS`.
  Regenerate: `python3 tools/gen-store.py`; drift check: `python3 tools/gen-store.py --check` (store-test me chalta hai).
- Gem price = `max(10, round(credits/200)*5)` — client `gemPrice()` aur generator dono me same.
- Wire: client `{t:'purchase', weaponId, currency:'credits'|'gems'}` → server `{t:'purchase', ok, code?, msg?, cost, credits, gems, weapons, profile}`.
  Codes: `noauth`, `unknown`, `owned`, `funds`. Client handler: `lbBuyItem()` / `lbPurchaseResult()`.
- Profile field `weapons: ['pistol', ...]`; `publicProfile().weapons`, `applyServerWeapons()` client side.
- `{t:'store'}` → catalog + ownership (abhi UI direct WEAPONS use karta hai).
- Tests: `tools/store-test.js` (server 15), `tools/store-ui-test.js` (browser 18); ZIP se excluded.

## Gems (paid only) + lobby offline switch
- Gems kisi bhi free path se nahi: `DAILY_REWARDS` me sirf credits (`gems:0`), `claimDaily()` reward.gems add nahi karta.
  Match/level-up rewards me gems nahi. Client daily fallback bhi credits-only.
- Store me `TOP-UP GEMS (REAL MONEY)` placeholder hai — payment gateway juda nahi, sirf note dikhata hai.
- Lobby state: `LB_OFFLINE` + `onlineUI()`; `setLobbyOffline(true)` = `mpLeave()` + queue/seg/FIND MATCH hide + note,
  `goOnlineLobby()` = `mpOpen()`. Bottom `#mpBtn` label online me **Offline**, offline me **Go Online**.
- `#lbFindBtn` (right panel) = online matchmaking entry. Portrait me right panel hidden hota hai.
- Test: `tools/lobby-offline-test.js` (27); daily-test day 7 credits-only.

## MP modal removed (lobby deck only)
- `#mpScreen` markup + `SCREENS`/`DEMO_SCREENS` entry hat gaye. `mpOpen()` ab sirf online connect karta hai
  (koi screen nahi kholta). `openDefaultScreen()` hamesha `showLobby()` karta hai.
- Queue: `#lbKindSeg` (ranked/casual) → `mpSetKind`, `#lbMpModeBtn` → `lbMatchModes()` sheet (`MP_MODES`, `mpSyncModeLabel`),
  `#lbFindBtn` → `mpFind()` (online na ho to `goOnlineLobby()`). Status `#lbNetNote` me (`mpNote` null-safe).
- Friends: `lbFriendsSheet()` (`#lbFriendsBar`, `#lbFriendsBtn`) — UID copy, `#mpQuery`/`#mpSearch`, `#mpFriends`, `#mpRequests`.
  `mpRenderFriends()`/`mpShowHits()` null-safe hain (sheet band ho to chup-chaap return).
- `#mpServer` hidden input lobby me shift hua. Portrait me right panel hidden — queue wahan nahi dikhta (rotate hint).
- Tests updated: `tools/lobby-offline-test.js`, `tools/lobby-demo/layout/mapsync`, `tools/daily-ui`, `tools/store-ui`.
- Server URL ek hi helper se: `mpServerUrl()` = `#mpServer` input → `localStorage.blackout_server` → page origin.
  Lobby se queue/FIND MATCH seedha `mpConnect()` karta hai (koi MP screen nahi), isliye input seeding `goOnlineLobby()` me bhi hoti hai —
  warna custom/test server ignore ho jata hai aur default origin par connect hota hai.
- Icons: sprite `<symbol>`s me fill/stroke attrs nahi hote, isliye global `svg.ic { fill:none !important;
  stroke:currentColor; stroke-width:2 }` rule zaroori hai — warna har icon black solid block banta hai.
  `tools/icon-audit-test.js` isko aur sprite-vs-`use` id mismatch ko pakadta hai.
- Permanent suite ab `tools/` me hai (temporary /tmp scripts sweep me kho jate hain):
  icon-audit (13), lobby-mpdeck (10), lobby-offline (27), lobby-layout (74), lobby-demo (17),
  lobby-mapsync (9), daily-test (11), daily-ui (11), store-test (15), store-ui (18), login-ui (11),
  mp-match (9). Sab ZIP se excluded (`tools/make-zip.py` SKIP_PREFIX).
- Mic scope (server par bhi enforce): `voicePeerOk(pid)` — `tdm` me sirf same `team`, `duel` me opponent,
  `br` me sab. Server `onVoiceSignal` me `voiceScopeOk(room, from, to)` TDM cross-team signals drop karta hai.
  Match start par feed me `MIC · sirf teammates` / `MIC · opponent se baat` aata hai; mic button title me bhi scope.
- Landscape-only app: pehla tap (`startFlow`) par `lockLandscapeNow()`; `showLobby`/`mpLeave`/`mpEnd` ab
  `keepLandscape()` call karte hain (lock chhutta nahi). Lock fail (iPhone/desktop) par `#rotateHint` lobby me bhi
  dikhta hai (pointer-events:none, login/splash par nahi).
- TDM voice verified 4-player (2v2) se: `tools/voice-team-test.js` — har player ka exactly 1 peer,
  wahi uska teammate, koi enemy peer nahi, mic ON par connection connected + remote audio 1.
  TDM match `MP_TDM_FILL_MS` ke andar sab queue hone par poore group ke saath shuru hota hai (2v2 test ke liye 1500ms).
- Device fallbacks (asli phone par hi dikhne wale cases) `tools/device-fallback-test.js` me emulate hote hain:
  HTTPS-less mic (`isSecureContext=false`), NotAllowedError + retry, iPhone (no Fullscreen/orientation), lock retry.
- Mic error text ek jagah: `micErrorText(e)` (HTTPS > permission > device missing > busy). Fail par `fsTip(msg, 8000)`,
  feed me `MIC: ...`, button title me bhi reason; `Voice.muted` true rehta hai.
- PWA: `manifest.webmanifest` + `icon.svg` project root me; server `/manifest.webmanifest` route deta hai
  (Dockerfile me bhi COPY). Portrait lobby me `#rotateHint.soft` = chhota bottom banner, match me full scrim.
- UID ownership server ke paas hai: `resolveUid()` device key (`hello.device`) -> `pidByDevice` /
  Firestore `devices/{key}`; claim ki hui UID doosri device par adopt nahi hoti. Client `MP_DEVICE` localStorage me.
- Search `onSearch` cloud profiles + live directory par chalta hai (offline bhi milta hai); `friendsPayload(pid)`
  `{friends, incoming, outgoing}` deta hai, isliye "Requested/Pending" UI server se aata hai (`mpOutgoingReqs`).
- `mpSaveName()` ab FRIENDS sheet rebuild nahi karta (sirf `#frUid`/`#mpUidShow` text) — warna search results
  aur typed ID ud jate the. `mpSearch()` query pehle padhta hai, `if (!Net.ready) mpHello()` dobara hello nahi bhejta.
- Sheet ke andar feedback `mpSheetNote()` se (`lbNote.live`); lobby ka `mpNote` modal ke peeche reh jata hai.
- Online/offline UI split `refreshNetChip()` me hota hai: online par `#lbPracticeBlock` (practice mode picker),
  `#lbArenaPanel` (arena map) aur `#deployBtn` hidden; `#lbOnlineStageNote` dikhta hai. Offline par ulta.
  Dhyaan: practice block ko alag div me wrap kiya gaya hai kyunki QUEUE + FIND MATCH usi panel me hain —
  poora panel hide karne se matchmaking bhi gayab ho jata tha.
- Test suites jinme `#mapBtn`/`#modeBtn`/`#deployBtn` use hote hain, wo pehle `#mpBtn` (Offline) dabate hain.
