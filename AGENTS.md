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
