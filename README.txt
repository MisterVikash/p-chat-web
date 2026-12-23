P-CHAT — PHASE 1 (WEB) KA KAAM
23 December 2026


=====================================================
1. KYA BANA
=====================================================

Do cheezein bani hain:

(A) Server 2.1.0 — Jaskaran ke 2.0.0 package par sirf teen cheezein jodi hain:
    1. Directory: GET /api/v1/directory aur GET /api/v1/directory/:accountId
       — sign-in kiya hua user baaki sabhi accounts ki list dekh sakta hai.
       Sirf display name aur wahi profile fields jo owner ne dikhane ko kaha ho.
    2. Profile: GET /api/v1/profile aur PATCH /api/v1/profile (POST bhi chalega)
       — display name, "online/last seen dikhao" ka switch, gender aur
       date of birth (dono ke alag-alag "dikhao" switch).
    3. Presence: online / last seen. Online seedha live WebSocket sessions se
       aata hai, last seen sirf memory mein rehta hai (restart par "pata nahi").

    Baaki sab waisa hi hai: messages store nahi hote, account aur public keys
    Firestore mein rehte hain, purane 80 tests bhi pass hain (ab total 91).

(B) Web client — ek static site, koi build step nahi:
    - Google sign-in (Firebase web SDK) aur uske bina local dev login.
    - Device keys WebCrypto se: Ed25519 identity, X25519 signed prekey,
      100 one-time prekeys.
    - Chat list: app mein sign-in kiya hua har banda, online/last seen ke saath,
      unread count aur naam se search.
    - 1-to-1 text chat: sent / delivered / read ticks, outbox + retry,
      reconnect, session refresh.
    - Do sounds: message bhejne par message_send, aane par message_received.
    - Accessibility shuru se: har control ka label, focus har screen par
      heading ya message log par jaata hai, ek live region se har badlav
      bol kar announce hota hai, poora keyboard se chalta hai,
      high contrast dark theme, 48px se chhota koi touch target nahi.


=====================================================
2. LOCAL KAISE CHALAYEIN
=====================================================

Server (Node 20+):
    cd server
    npm install
    npm run build
    NODE_ENV=development AUTH_MODE=dual STORE_DRIVER=memory PORT=8787 \
      ALLOWED_ORIGINS='*' JWT_SECRET='koi-lamba-random-string-32-se-zyada' \
      node dist/index.js

Web client:
    cd web
    python3 -m http.server 8090
    Browser mein http://127.0.0.1:8090 kholo.

Zaroori: page HTTPS ya localhost se khulna chahiye. Warna browser WebCrypto
band kar deta hai aur app khud bata deti hai. Phone se LAN par test karna ho
to HTTPS chahiye (ya `ngrok`/Cloudflare tunnel), sirf http://192.168.x.x se
nahi chalega.

config.js mein serverUrl badal do. Firebase wala hissa khaali hai — bharne par
Google sign-in chalu ho jayega (Firebase console > Project settings > Web app).
Wahi config public hoti hai, secret nahi.


=====================================================
3. AAJ KAUN SA LOGIN PATH
=====================================================

config.js mein asli Firebase project (p-chat-1d4b0) ki web config bhar di gayi
hai. Par 23 Dec 2026 ko jo apiKey mili wo Google khud reject kar raha hai
("API key not valid", API_KEY_INVALID) — browser mein Google button dabane par
yahi error aata hai. Isliye:

- Abhi tester "Local development login" wala panel use kare — naam likho,
  account ban jayega. Yeh deployed server par bhi kaam karta hai.
- Google sign-in tab chalega jab Vikash Firebase console se nayi apiKey
  copy kare (Project settings > Your apps > web app) aur Google Cloud console
  mein Identity Toolkit API on ho aur key par localhost ki rok na ho.
  Client ka code taiyar hai: config, SDK load, accountId derivation sab
  check kiya hua hai.
- Deployed server abhi AUTH_MODE=dual aur STORE_DRIVER=memory par hai, to
  restart/redeploy par test accounts mit jate hain. Naya server 2.1.0
  Firestore + service account ke saath deploy karne ke baad accounts bache
  rahenge. Service account key server ke environment mein jaati hai,
  client mein kabhi nahi.


=====================================================
4. KAISE TEST KAREIN (do accounts, do browser)
=====================================================

1. Ek normal window aur ek incognito window kholo (do alag localStorage
   chahiye, warna dono ek hi device ban jayenge).
2. Dono mein http://127.0.0.1:8090 kholo, alag-alag naam se dev login karo
   (jaise Asha aur Bharat).
3. Dono ki chat list mein ek doosra dikhega. Kisi ek par Enter dabao.
4. Message likho, Enter dabao. Doosri window mein sound bajega, unread
   badge aayega, aur live region "New message from ..." bolega.
5. Doosri window mein chat kholo: bhejne wale ki window mein tick
   delivered se read ho jayega aur "Read by ..." announce hoga.
6. Profile panel kholo, naam badlo, switch badlo, Save dabao. Doosri window
   mein Refresh dabao — naya naam wahan dikhega.

Jo maine khud chalaya (headless Chrome, do browser contexts, asli crypto):
- dev login dono taraf, directory, chat, send/receive, ticks, unread,
  profile save, doosre user ko naya naam dikhna, Escape se wapas list par.
- WebSocket par jo frame gaya usme plaintext nahi tha (sirf ciphertext).
- Screenshots /workspace/pchat/screenshots mein hain.

Jo main test nahi kar paya: asli Google sign-in (Firebase project nahi hai),
audio sunna (headless browser), aur screen reader ke saath asli test
(NVDA/TalkBack) — woh aapke phone/laptop par karna padega.


=====================================================
5. KYA ABHI NAHI HUA
=====================================================

Phase 1 se bahar (plan ke hisaab se):
- Voice message, photo/video/audio attach, poll, reply, copy, delete, search.
- Groups, admin panel, calls, .pc backup, broadcast/report.
- Hindi/Punjabi UI. Abhi saara text English mein hai, ek hi file mein rakha
  hai taaki translate karna aasan rahe.
- Profile picture, verified tag, "edit my info".
- Android (Compose) aur Windows (wxPython/WebView).

Phase 1 ke andar jo chhoot gaya:
- Gender aur date of birth Google se nahi aa rahe. Firebase token mein naam
  aur email aate hain, gender/DOB nahi (uske liye Google People API ka extra
  scope chahiye). Isliye abhi user khud bharta hai; plan ka "Google se aayega"
  wala hissa baad mein.
- Ek se zyada device: server per-device encryption support karta hai aur
  client har device ke liye alag envelope bhejta hai, par do device wale
  asli test nahi kiye.
- "Last seen" restart par bhool jata hai (memory only) — design se.
- Message search, block, notification panel — Phase 2/3.


=====================================================
6. SECURITY NOTE (dhyan se padho)
=====================================================

Kya protect hota hai:
- Har message apne device par encrypt hota hai. Server ke paas sirf ciphertext,
  nonce aur routing ids jaate hain. Message store hi nahi hota.
- Scheme: har message ke liye naya X25519 ephemeral key. Teen DH:
  ephemeral vs receiver ka signed prekey, ephemeral vs one-time prekey
  (agar bacha ho), aur sender ka signed prekey vs receiver ka signed prekey.
  Teenon ko HKDF-SHA256 se 32-byte AES key banate hain, phir AES-256-GCM.
  Poora header + ciphertext sender ke Ed25519 identity key se sign hota hai.
- Har recipient device ke liye alag envelope, alag prekey — do device wale
  user ke dono device alag-alag decrypt karte hain.
- TOFU pinning: kisi device ki identity key pehli baar dekhi, yaad rakh li
  jati hai. Baad mein wahi device doosri key bheje to message reject hota hai.

Kya protect NAHI hota (saaf-saaf):
- Double Ratchet nahi hai. Ek message ka ephemeral key sirf us message ko
  forward-secret deta hai. Agar receiver ka signed prekey (private) chori ho
  jaye, purane messages khul sakte hain. Upgrade ke liye wire format mein
  version aur algorithm ka naam hai, to baad mein ratchet daal sakte hain.
- Server prekey bundle ke baare mein jhooth bol sakta hai (apni key de kar
  beech mein aa sakta hai). Iska asli ilaaj safety numbers hain — Phase 1 mein
  nahi hain. Abhi TOFU pinning thodi madad karta hai, poora bharosa nahi.
- Server ko metadata dikhta hai: kaun kab kisko message bhej raha hai, size,
  timing. Woh store nahi karta, par dekhta hai. Ye zero-persistence design
  ka hissa hai, chhupaya nahi ja raha.
- Keys localStorage mein hain. Us origin par koi script chal jaye (XSS) to
  keys nikal sakti hain. Isliye hosting par CSP lagao (neeche diya hai) aur
  page par koi teesra script mat daalo.
- Firebase web config public hai — usme koi secret nahi. Service account JSON
  sirf server ke environment mein jata hai, client tak kabhi nahi.
- Device ban / Play Integrity wala hissa Phase 6 hai.

Hosting par CSP (jab site deploy karo):
    Content-Security-Policy: default-src 'self'; script-src 'self'
      https://www.gstatic.com; connect-src 'self' https://<server-host>
      wss://<server-host> https://identitytoolkit.googleapis.com
      https://securetoken.googleapis.com; img-src 'self' data:;
      style-src 'self'; base-uri 'none'; form-action 'none'
(Yeh config.js ke Firebase project ke saath test karke lagana.)

Server ke naye endpoints ke rules:
- Directory mein sirf display name aur woh fields aate hain jo owner ne
  on kiye hon. Gender/DOB default OFF hain. Online/last seen bhi OFF ho sakta
  hai (tab null jaata hai, value nahi).
- Profile update mein accountId body se nahi, session token se aata hai.
  Body mein accountId bhejne par 400 aata hai (schema strict hai).
- Profile update se pehle display name sanitise hota hai (control characters,
  bidi overrides hata kar), aur date of birth asli calendar date honi chahiye.
- Server par ab teen cheezein persist hoti hain: account + public keys,
  profile (naam, optional gender/DOB, teen switch), aur one-time prekeys.
  Messages, contact list, "kisne kisko message kiya" — kuch nahi.


=====================================================
7. SERVER MEIN KYA ADD HUA (file list)
=====================================================

Nayi files:
    src/directory/types.ts               profile + directory ke types
    src/directory/serde.ts               document padhna/likhna
    src/directory/clone.ts
    src/directory/memory-profile-store.ts
    src/directory/firestore-profile-store.ts   profiles/{accountId}
    src/directory/presence.ts            online / last seen
    src/directory/service.ts             rules: visibility, validation
    tests/directory/directory.test.ts    11 naye tests

Badli files:
    src/transport/http-server.ts         naye routes + login par profile
    src/transport/websocket-server.ts    presence hooks
    src/transport/cors.ts                PATCH allow
    src/config/index.ts                  FIRESTORE_PROFILES_COLLECTION
    src/auth/firebase/verifier.ts        naam (Google display name)
    src/identity/store/firebase-admin-adapter.ts   name claim
    src/index.ts                         directory store boot par
    src/version.ts, package.json         2.1.0
    docs/PROTOCOL_v1.txt, docs/CHANGES.txt, README.md, .env.example


=====================================================
8. AGLA KAAM (mera suggestion)
=====================================================

1. Yeh server deploy karo (Firestore + Firebase), config.js bharo, asli
   Google login se ek baar test karo.
2. Uske baad Phase 2: voice message (TRANSFER_* frames server mein pehle se
   hain), phir attach/reply/copy/delete.
3. Screen reader se ek baar poora chat flow chala kar batao kya kharab laga —
   accessibility ka asli test wahi hai.
