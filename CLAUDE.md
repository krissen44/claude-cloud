# Scrappy XRP — Bark Arena game + scrappyxrp.fun website

Project context for Claude Code. The owner speaks **German**: answer in German, keep code, comments and
commit messages in English. They deploy by uploading ZIPs to **Hostinger**, so finish work with a ZIP of
exactly the files to upload and say where each goes. **Game: always the full project ZIP** (package.json, server.js,
worker.js, fight-engine.js, pages.js (since v43), public/, node_modules/) — Hostinger's Node.js deploy ("Neue Dateien hochladen") rejects a
ZIP with only changed files ("Nicht unterstütztes Framework oder ungültige Projektstruktur"). Website ZIPs go into
`public_html/` via the file manager and may contain only the changed files.

## What's in this repo

| Path | What it is | Where it runs |
|---|---|---|
| `server.js`, `worker.js`, `public/index.html`, `package.json` | **Bark Arena**, the Pixel Scrappy NFT fighting game | Hostinger Node.js app → `https://game.scrappyxrp.fun` |
| `website/` | Pieces of the **scrappyxrp.fun** site (static files) | Hostinger `public_html/` |

Git branches used so far: `claude/dreamy-pasteur-du9fm3` (up to v29), `claude/upbeat-hypatia-cht3ou` (v30+), `claude/kind-fermi-88buj2` (v33 Dash … v39) — repo `krissen44/claude-cloud`.

**Release rule (owner's decision):** changes are **not uploaded one by one**. They collect during the week and go live
together at the **week roll (Monday 00:00 UTC)**. Record every change in `RELEASE.md` (what, why, upload steps) and
hand over one combined package for the week start; don't tell the owner to upload mid-week.

## Collection facts

- **Pixel Scrappy**: 5,000 NFTs on the XRPL. Issuer `rGAVUGyhdbxQs1G7nwCCFU4w8P4HfgFKD6`, **taxon 369**.
  Metadata `ipfs://bafybeid7e5yfl4x2mr5hlhs2z574ohmmcx4eewarnwbv7a3euln7sgz3de/<n>.json`.
- #1–#20 are hand-made Legendaries (built-in kits in `DATA.legendaries`), 49 Mythics, 126 traits over 8 layers.
- The issuer wallet also holds taxons 589 and 10001 (other collections) — only 369 is Pixel Scrappy.
- The site serves every image at `/pixelscrappy/nfts/<n>.png` (fallback `/pixelscrappy/scrappy-5000/01_bilder/<n>.png`).
- xrp.cafe: `https://xrp.cafe/collection/pixel-scrappy`. Scrappy blue: `#1b8ce3`; site accent `#0f76c6`, ink `#0e1726`.

---

## Bark Arena (the game)

### Architecture
- **Wallets** (owner's wish: **Joey Wallet is named first and marked recommended everywhere** — game, website, videos): "Connect wallet" in the game opens a chooser: **Joey app** ⭐ Recommended (WalletConnect v2,
  QR on desktop / `wc:` link on phones), **Joey extension** or **Xaman** (QR / deeplink) (provider `window.joey`, npm `@joeywallet/wallet-sdk` — extension live in the Chrome Web Store since 24 Oct, `JOEY_EXT_URL`, install button `walletErr`; test `tools/test/joey-ext.mjs`,
  `signIn` → CAIP-122). WalletConnect project ID (Reown, not secret, domain-allowlisted to game.scrappyxrp.fun):
  `CONFIG.WC_PROJECT_ID` in `public/index.html`. `public/wc.js` = esbuild bundle of `@walletconnect/sign-client` +
  `qrcode` (recipe in `tools/wc/`), loaded only on demand. Joey app has no WC sign-in method, so it signs
  `xrpl_signTransaction` of a 1-drop self-payment (temREDUNDANT, never submittable) with the nonce in a memo; the
  server verifies it like the Ledger challenge (`txBlob` or `signedTx`).
- **`server.js`** — plain Node 20 `http` server. npm deps (only for Joey signature checks): `ripple-keypairs`,
  `ripple-binary-codec` — the Hostinger ZIP ships `node_modules/` so no install step is needed. Serves `public/index.html` at `/` and forwards
  `/api/*` to `worker.js`. Provides the storage the worker needs:
  - `STORE` → JSON file `DATA_DIR/store.json` (players, weekly rows, holdings, packs), flushed every 2 s, atomic write.
  - `KV` → in-memory cache with TTL.
  - `FILES` → disk cache `DATA_DIR/cache/` for NFT metadata and images (they never change; avoids IPFS 429s).
  - `session.secret` in `DATA_DIR` unless `SESSION_SECRET` is set.
  - **Private-beta gate**: if `ACCESS_KEY` is set, page + API need the cookie from one visit to `/?key=ACCESS_KEY`;
    everyone else gets a "coming soon" page (API: 403). `/api/public/*` stays open.
  - `DATA_DIR` defaults to `~/bark-arena-data` (outside the app folder, so Hostinger redeploys don't wipe it).
- **`worker.js`** — the API. Written Cloudflare-Worker style (`export default { fetch }`), also supports D1
  (`env.DB`) — the Node server passes `env.STORE` instead. Keep both code paths when changing storage.
- **Cloud save**: `SAVE.save()` stamps `updatedAt` (not for automatic day/week roll-overs, `save(true)`) and queues a
  push to `/api/save` 3 s later (`cloudQueue`/`cloudPush`, keepalive on page hide). On sign-in `cloudPull()` adopts the
  server save if it is newer, else uploads the local one. The kennel image cache (`ba_dogs:*`) is not synced.
- **`fight-engine.js`** — runs the game's own engine on the server: the pure sections of `public/index.html` are
  marked `//@engine … //@/engine` and loaded into a `node:vm` sandbox (`loadEngine` → `defFromMeta`, `start`, `round`).
  **Keep those sections free of DOM/UI code**; the server refuses to start if fewer than 8 are found.
- **`public/index.html`** — the whole game client in one file (≈2,300 lines: CSS, a big `DATA` JSON on line ~243
  with fighters/traits/combat/legendaries/sets, engine, UI). Progress lives in `localStorage` (`ba_save_v1:<account>`).

### Environment variables (Hostinger)
`ISSUER=rGAVUGyhdbxQs1G7nwCCFU4w8P4HfgFKD6`, `TAXON=369` (empty/`*` = any taxon), `XUMM_API_KEY`, `XUMM_API_SECRET`,
`RETURN_URL=https://game.scrappyxrp.fun/`, `ADMIN_KEY` (admin dashboard; unset = admin off), optional `TEAM` (extra team wallets, comma-separated; the issuer always counts as team), `DISCORD_WEBHOOK_FIGHTS` (#fights) / `_STATS` (#arena-stats) / `_CLUB` (#search-arena-fight), fallback `DISCORD_WEBHOOK`, `DISCORD_CLIPS` (v32), `FAIRPLAY=off` / `FAIR_SINCE` (v32), `DASH_THEME` (v33, default look sleigh|rocket), `DASH_OPEN_ROCKET` (v39, default 2026-11-01) / `DASH_OPEN_SLEIGH` (default = `DASH_ADVENT`), `DASH_TEST_CODE` (v39, testers fly a locked look, runs not booked; default `scrappy589` in worker.js, `off` disables), `DASH_ADVENT` (start day, default 2026-12-01), `DASH_DAY_PRIZE` (text) / `DASH_DAY_PLACES` (1), `DASH_GRAND_PRIZES` (rarity per overall place, default `Epic,Rare,Rare,Uncommon,Uncommon`), `ACCESS_KEY`, `SESSION_SECRET`, `DATA_DIR`, `IPFS_GATEWAY`,
`META_HOSTS`, `ORIGIN`, `PORT`.

### API (`/api/...`)
| Route | Auth | Purpose |
|---|---|---|
| `/check?account=r…` | – | Setup self-test: config, NFTs found, metadata/image fetch, NFTs grouped by issuer/taxon |
| `/auth/start` (POST), `/auth/status?uuid=` | – | Xaman SignIn payload → session token (HMAC, 7 days) |
| `/auth/joey/start` (POST), `/auth/joey/verify` (POST) | – | Joey Wallet sign-in: one-time nonce (5 min) → CAIP-122 "Sign in with XRPL" signature, or for Ledger accounts a Sequence-0 self-payment with the nonce in a memo; checks domain (RETURN_URL/ORIGIN hosts), key↔address, nonce, freshness → same session |
| `/ladder[?week=YYYY-MM-DD]` | optional | Weekly top 10 (xp/wins/streak) + caller's rank (`mine`) |
| `/public/board` | – | Public standings for the website: this week + last week, players and packs; CORS `*`, cached 60 s |
| `/me/kennel[?fresh=1]` | ✔ | Player's Pixel Scrappys from the ledger; records holdings; `hint` when nothing matches |
| `/meta?uri=`, `/img?u=` | ✔ | Metadata / image via IPFS gateways (raced in parallel) + disk cache |
| `/taken` | ✔ | Token numbers held by any signed-in player (never drawn as rivals) |
| `/packs`, `/pack` (POST join/leave/cancel) | ✔ | Real pack membership + standings for 9 weeks |
| `/stats` (POST) | ✔ | Weekly wins/losses/xp/streak (server keeps the max) |
| `/profile` (POST `{name}`) | ✔ | Set/clear the display name (409 `name_taken`, 400 `bad_name`) |
| `/arena/rivals` | ✔ | Up to 30 Scrappys held by other players, today's registered squads first `{token,id,uri,lvl,owner,squad}` |
| `/arena/squad` (POST `{ids}`), `/arena/result` (POST `{id, attackerWon}`) | ✔ | Register today's squad / report an arena fight vs another player's dog |
| `/arena/defense`, `/arena/defense/claim` (POST `{upTo}`) | ✔ | Pending defence bond XP for the caller / mark it collected |
| `/chat[?since=id&ch=pack]` (GET), `/chat` (POST `{text, ch?}`) | ✔ | In-game chat (v36: `ch=pack` = own pack channel): last 80 messages (no wallets in the feed), plain text, no links except scrappyxrp.fun/xrp.cafe, no family seeds, 1 msg / 4 s; 403 `muted` |
| `/club/me` (incl. `lobby` = open challenges), `/club/create` (POST `{dogId, opponent?, open?}`), `/club/state?id=`, `/club/join` (POST `{id,dogId}`), `/club/cancel`, `/club/move` (POST `{id, move}`), `/club/leave` | ✔ | Fight Club beta: the server is the referee (see below) |
| `/save` (GET/POST) | ✔ | Full browser save per wallet (cloud backup + cross-device sync), file `DATA_DIR/saves/<account>.json` |
| `/lend/seek` (POST `{on}`) | ✔ | A non-holder with a name puts themselves on the "looking for a dog" list (7 days); `/lend` GET returns `seeking` + `seekers` |
| `/lend` (GET; POST `{dogId,to,days}`), `/lend/end` (POST `{id}`), `/lend/report` (POST `{id,bond,trainer}`), `/lend/claim` (POST `{upTo}`) | ✔ | Lending: loans given/taken + rewards waiting for the owner; borrower reports XP earned with the dog |
| `/public/dog?t=` | – | Career of a dog (v43): bond, W/L, titles, trainers, best fights, guest record, traits; names/short wallets only, cached 60 s (CORS `*`) |
| `/public/vs/start`, `/public/vs/round` (POST text/plain `{guest, t, dog}` / `{guest, fid, a, b}`) | – | Guest fight against a dog by its challenge link (v43), refereed in `FIGHTS` (`kind: guest`), never booked |
| `/public/fame` | – | Hall of Fame (v36): every frozen week's podium, prize token, best pack, sha256, anchor (CORS `*`, 5 min) |
| `/public/results[?week=]` | – | Frozen results of a finished week: canonical `json` string + `sha256` + `anchor` tx + prizes (CORS `*`) |
| `/prizes`, `/prizes/claim` (POST `{week,place}`), `/prizes/status?uuid=` | ✔ | The player's prize offers; claim → Xaman NFTokenAcceptOffer payload for the ledger sell offer |
| `/admin/season`, `/admin/anchor` (POST `{week}`), `/admin/prize` (POST `{week,place,nftId}`), `/admin/xaman?uuid=` | `?key=ADMIN_KEY` | Week close: results, treasury, Xaman payloads signed by the issuer wallet, payload status |
| `/admin/chat`, `/admin/chat/del` (POST `{id}`), `/admin/chat/mute` (POST `{account,on}`) | `?key=ADMIN_KEY` | Chat moderation (also on the `/admin` page) |
| `/replay` (POST), `/tv` (GET; POST `{off}`), `/src` (POST `{src,at}`) | ✔ | Upload a finished fight as replay (moves + dice) / Bark Arena TV opt-out / first-touch source of a new player |
| `/public/replays[?n=&skip=]`, `/public/replay?id=`, `/public/dogimg?t=`, `/public/hit` (POST `{src,ev}`) | – | TV + Shorts playlist, one replay, collection image (disk cache), website funnel ping (`view/mintview/mint/play/demo`) |
| `/bonus` (GET), `/bonus/claim` (POST) | ✔ | Extra ranked fights (admin-granted, or once automatically by `bonusAuto` = v31.1 day-one compensation, blob `tixbonus_auto`), collected once on the kennel load (`loadBonus`, note card), blob `tixbonus` |
| `/admin/tickets/scan?since=`, `/admin/tickets/grant` (POST `{grants:[{account,n}], from?, note?}`) | `?key=ADMIN_KEY` | Holders who started since a week (first weekly row) + their day-one grant; grant from a day on (default tomorrow, 7 days) |
| `/admin/funnel` | `?key=ADMIN_KEY` | Website visits per source/day + players per source (`srcs` blob) |
| `/lend/list` (POST `{dogId, days, note}`), `/lend/unlist` (POST `{id}`), `/lend/take` (POST `{id}`) | ✔ | Lending market (v32): holders offer dogs, any player borrows with a tap (holders too since v32.1, 1 at a time); `/lend` GET adds `listings` (mine) + `market` (open offers, no wallets) |
| `/fight/start` (POST `{kind, dog, opp:{token\|legendary\|rid}, lvl, oppLvl, bonus, path, run, stage}`), `/fight/round` (POST `{fid, a, b}` → `{seed, hp, over, verdict, boss}`), `/fight/abort`, `/fight/ghost` (POST `{squad, opps}`) | ✔ | v32 referee: ranked + live arena fights run on the server too, dice seed per round after both moves; ghost tournaments run on the server |
| `/boss` (✔, incl. `mine`), `/public/boss` (–) | | The weekly boss: Legendary `n`, `name`, `hp/max`, `top`, `down`, `killer`, `reward` |
| `/ach` (GET; POST `{ids}`), `/ref` (GET; POST `{name}`) | ✔ | Achievements (server-only: podium, recruiter, bossfall) / invites |
| `/admin/fair[?week=]` | `?key=ADMIN_KEY` | Claimed vs verified week per player, flags |
| `/admin/clips` (GET list), `/admin/clips/upload?name=` (PUT), `/admin/clips/file?name=[&download]`, `/admin/clips/posted` / `delete` (POST) | `?key=ADMIN_KEY` | Shorts clips — **handled in `server.js`** (Node only, files in `DATA_DIR/clips`, kept 30 days) |
| `/dash/start` (POST `{dog, skin, code?}` → `{id, seed, test?}`), `/dash/end` (POST `{id, score, ticks, w, inp}`), `/dash/board` (optional auth), `/public/dash` (–) | ✔ | Scrappy Dash (v33): the server replays the run from seed + inputs (`env.DASH`) and books its score; best per day `dashday:<day>` + week `dash:<week>`; board = `today`, `yesterday`, `week`, `opens`, `advent` (24 days, winners, `overall`; `grandPrizes` rarity only) |
| `/admin/dash` (+ treasury check `have`/`needGrand`/`needDays`, `plan`), `/admin/dash/prize` (POST `{key, place, nftId}`), `/admin/dash/plan` (POST `{auto:true}` or `{plan:{key:nftId}}`) | `?key=ADMIN_KEY` | Advent Dash: frozen days (`dash-<day>`) / season (`dash-grand-<from>`) with winners → Xaman offer from the treasury; prize plan blob `dashplan:<from>` (`dash-<day>`, `grand-<n>`) shown in the calendars; planned pieces are kept out of the weekly treasury (`dashReserved`, `/admin/prize` → 409 `advent_reserved`, v39.3) |
| `/public/dash/code` (POST `{code}`) | – | Tester code check (v39), 8 wrong tries per address/hour |
| `/public/dash/start`, `/public/dash/end` (POST text/plain `{guest, …, name}`) | – | Guests without a wallet (v40): device id `guest` → run; name after the run (player-name rules, not taken), booked as `g:<id>`, blob `dashguests`; 3 new ids per address/day; `/dash/board?guest=` marks own rows |
| `/public/dash/claim` (POST text/plain `{key, place}`; GET `?uuid=`) | – | Website claim of an Advent prize: Xaman NFTokenAcceptOffer request for the winner's wallet (only they can sign) / its status (only accept payloads of `dash-` prizes) |
| `/admin/export[?download=1]`, `/admin/csv` | `?key=ADMIN_KEY` | Everything as JSON backup (summary, per-player rows, raw store + saves) / players as CSV. Dashboard page: **`/admin`** |

### Game rules (as implemented — keep the website guide in sync)
- **Fight**: 10 rounds, healthiest (% HP) at the bell wins. HP 16 + rarity bonus (Unc/Rare +1, Epic +2, Legendary +2, Mythic +3).
  Energy starts 2, +1/round, max 9. **Bite** 4–7, 15% miss, +2 vs taunt. **Guard** blocks bite, +1 energy and
  **snaps back 2** (`C.guard.snap_vs_bite ?? 2`). **Taunt** +2 energy, chips 2 through guard. **Frenzy** from round 7: +1…+4 bite damage.
- **Kit**: only the 3 rarest of 8 traits fight, max 1 active ability. Mythic sets add a set bonus; Legendaries use hand-built kits.
- **Opponent AI (v30)** (`ai()`, `predictFoe()`, `aiLearn()`, `aiPickAbility()`, all in an `//@engine` section): predicts the
  player's next move from this fight (order-1/2 context + frequency) **and from earlier fights** (`AIM` = per-player
  transition counts, kept in the save as `SAVE.data.ai`, loaded in `startFight`, only learned from the real player, never
  in ghost sims). It scores three answers to its read (counter / counter-the-counter-player / one more, `f.lv`, carried
  over in `AIM.lv`) and plays the one that works, so baiting a pattern stops paying. Skill `aiSkill(foe)` = .30 at bond 1
  → .975 at bond 10: follows reads more often, casts abilities when they pay (heal when hurt, damage when no guard is
  expected, shields vs bites), reads the board (guards a loaded foe ability) and plays the score in the last 2 rounds.
  Never peeks at the current move (except the intended 30% "Insight" trait). Benchmark `node tools/test/ai-sim.mjs`
  (player win % at bond 1/5/10, ±3 noise): random ≈46–50 everywhere, always-bite 23/14/6, alternating 10/5/2, counter-the-counter 41/39/46
  (old AI: 67–71), adaptive 48/47/43. Real players won 76 % (top 88–95 %) against the old AI in week 2. Re-run after AI/rule changes.
- **Rivals (ranked fights)**: random collection dogs (#21–5000, `COLLECTION_SIZE`), fetched in the background into a rotating pool
  (`OPP`), ~12% Legendaries, never a token in `/taken`; demo dogs only until the pool loads. Bond level ±1 of yours.
- **Rivals (arena)**: since v35 every dog of every player active this week (team out, round-robin by owner, 90 max; page loads 18 then more); only Scrappys other signed-in players hold (`/api/arena/rivals`, from `holdings[].dogs` + the
  owner's cloud save for the real bond level), labelled "#123 from <name|short wallet>" (`RIVALS`, `ensureRivals`,
  `ghostOpp`, `rivalLabel`). No other players yet / demo → a "wild" collection dog without owner. No invented handles anywhere.
- **Arena defence XP**: picking a squad registers it for the UTC day (`/api/arena/squad`, `arenaRegister`). Rivals come
  from registered squads first. Each arena fight against another player's dog is reported (`/api/arena/result`,
  `arenaReport`); if that dog is in its owner's squad today, the owner gets bond XP queued (18 win / 6 loss, cap 120 per
  dog per day, max 12 reports per attacker per day). The owner collects it on the next kennel load (`/api/arena/defense`
  → `claimDefense` → `SAVE.bondXp`, then `/api/arena/defense/claim`) with a notice. Bond XP only — no trainer XP/ladder.
- **Team wallets**: the issuer (+ `TEAM` env) plays for testing — shown with a TEAM tag on ladder, public board, chat
  and in frozen results (`team: true`), but skipped for prizes and not counted in pack standings (`isTeam`).
- **Chat**: 💬 button bottom-right on menu screens for signed-in players (hidden in the ring), `CHAT`, `chatSync`,
  `chatPoll` (4 s open / 25 s closed for the unread badge), `chatSend`. System messages announce open Club challenges
  and borrow requests (`chatSystem`). Stored as blob `chat` (`STORE.blobGet/blobSet`; D1 table `blobs`).
- **Kennel ranking**: sort buttons Bond (default; medals 🥇🥈🥉 then #n, by bond level, XP, W−L) / Rarity / Number
  (`KSORT`, `bondOrder`, saved in `localStorage.ba_ksort`). "Top dog" line in the kennel card.
- **Name nudge**: after a ranked win or a live arena run with a win, a player without a name gets "✏️ Set a name" (`nameNudge`).
- **Player names**: optional display name (`/api/profile`, 3–16 chars `[A-Za-z0-9 _.-]`, unique case-insensitive, no
  wallet look-alikes), set via ✏️ in the wallet card; shown in ladder, public board, arena labels and admin.
- **Tickets**: 5/day + 1 per extra owned Scrappy (max 10), bank max 15 — unused ones carry to the next day but **not into a new week** (Monday starts at the daily grant, `newWeek` in `checkDay`). Ranked XP: win 30, loss 12, +10 vs rarer.
  Casual = no XP and does **not** touch the streak.
- **Streak**: consecutive wins in ranked fights and live arena fights only (`streakAfter`).
- **Bond** levels 1–20 since v35 (`need` = 60 + (l-1)·45 below 10, then 465 + (l-10)·90), perks at 2/4/6/8/10/12/14/16/18/20 (server `BOND_MAX`). Rival bond `rivalBand` (±1; ≥ yours from 6; up to +2 from 10 — page + referee), rarer rivals and a sharper AI (`ek`) past bond 10. Trainer level every 250 XP. 3 daily quests.
- **Arena**: **3 knockout tournaments per UTC day** (`ARENA_RUNS`), squad up to 3, quarter/semi/final, XP 0/35/60/100
  shared across the squad, ghosts half XP. A tournament counts when it starts. Demo is unlimited.
- **Packs** (server-enforced): 4 packs, max 10 members, ranked by **wins per member**. One pack a week: joining with no
  pack is instant and locks the week (`lockWeek`); switching or leaving is only queued for Monday 00:00 UTC
  (`pending`, `"-"` = leave). Weekly bonuses Fang/Hide/Spirit, one per pack, defend +10%/+20%, barred after 3 weeks.
- **Fight Club (beta, Season 1)**: duel by name (`opponent` = display name) or invite link `/?duel=<id>` (opens the
  Club tab after sign-in). Both send a move (`bite|guard|taunt|ab0-2`); the server resolves the round with the shared
  engine and a random seed, stores `{t,a,b,seed,auto}` and both pages replay rounds with `resolveSeeded` (A = left =
  challenger). 20 s per round (`CLUB_TURN_MS`), missed round = auto-guard, 2 misses = forfeit, leave = forfeit, invites
  expire after 15 min, max 3 open per player. **Open challenges** (`open: true`) show for everyone in the Club tab
  (`lobby`, "📣 OPEN CHALLENGES", newest 12) and are announced in the chat. Own record (`clubAdd/clubGet`), no tickets, no XP. Client: `SC`,
  `scClubView`, `scEnter`, `scStep`, `scControls` in `public/index.html`; the old ROOM (P2P) code stays for hosts with a
  realtime room. Season 2: matchmaking, Elo, Club ladder.
- **Week close (verifiable results + prizes)**: 15 min after Monday 00:00 UTC a finished week is frozen once
  (`weekResult` → `db.results[week]` = canonical JSON of players, packs, prize winners + SHA-256). `/admin` shows it:
  "⚓ Anchor" = Xaman QR for an AccountSet from the issuer with memo `barkarena/results` `{week, sha256, results URL}`;
  "🎁 Send" = Xaman QR for NFTokenCreateOffer (Flags 1 sell, Amount "0", Destination = winner) with an NFT from the
  **treasury = Pixel Scrappys held by the issuer wallet**. `/admin/season` returns each treasury piece with its rarity
  (`treasuryRarity`: metadata `Rarity`, #1–20 = hand-built Legendary, `rank` 7…1); the admin page pre-picks unsent prizes
  rarest-first (1st, 2nd, 3rd, pack, lender lines; hand-built Legendaries only with the checkbox) and has
  "🎁 Send all" (one Xaman QR after another, `sign(…, onDone)`). Prizes: top 3 of the XP ladder + the most active member
  (wins+losses) of the winning pack who isn't already top 3. Winners see a card in the kennel (`PRIZE`, `prizeCards`,
  `prizeClaim`) → Xaman NFTokenAcceptOffer, or accept in any wallet (claim then detects ownership). The website shows
  prizes + tx + hash under "Last week — final". No key on the server — every ledger write is a Xaman signature.
- **Lending** (Season 1): a holder lends a dog (by player name, 1–14 days, max 3 out) to any other player — since
  v32.1 holders may borrow too (max 1 borrowed per player). NFT never moves; `db.loans`. Ends early by either side, or when the owner no longer
  holds the dog. Borrower's kennel shows it (`f.borrowed`, bond level from the owner's cloud save via `SAVE.setBond`);
  `SAVE.award` → `lendGain` → `/lend/report`: the bond XP goes to the dog, **25 %** of the borrower's trainer XP to the
  owner (cap 150/day), queued in `db.lendq`, collected on the owner's next kennel load (`loadLending`). Borrowed dogs
  can fight ranked + arena, not the Club, and don't register for arena defence. Non-holders can tap "🙋 I'm looking
  for a dog" (needs a name; blob `lendseek`, 7 days); holders see the names in their lend card (tap = fill in). Prize share: a prize won with ≥ 50 % of
  the week's XP on one borrowed dog adds a line `L<place>` for the lender in week close (admin decides to send it).
- **Stage visuals (v27)**: `stage()` picks a backdrop by `stageTheme()` — `meadow` (ranked/casual), `arena` (`arenaRun`),
  `club` (`clubMode`) — built in `scenery()` (CSS-animated DOM: birds, tufts, pennants SVG, crowd, spotlights, neon).
  The fx canvas (`fxInit(canvas, theme)`, `loop`, `drawMark`) draws particles, `marks` (ring, star, streak, wave,
  bubble, flash) and an ambient layer per theme. `play()` maps engine events to effects (`chomp`, `fxBubble`, `fxWave`
  + `sayBubble`, `anim(..,'dodge'|'charge')`, `stageMood` for dusk/frenzy, `koFx` + `confetti` at the end). Hit flash = `hitFlash`: white `.hitw` overlay masked with the sprite, removed after; **never change the sprite's own `filter` in a fight** (stuck white dogs on iPhone Safari, v32.2–v32.4). Never put
  visuals inside the `//@engine` sections. `RM` = prefers-reduced-motion → no ambient, no shake.
  v28: bites use `lungeTo` (WAAPI, real distance, holds at the rival) + `lungeBack` on impact/miss/round end; jaws =
  SVG `chomp()`, `biteMarks()`, `comic()`. Abilities: `abStyle(ab)` maps ability id/effect to a style; `abCast` (on the
  caster at the moves event), `abShot` (replaces the laser/bolt event), `abImpact` (instead of jaws), `wardFx` (shield
  event). A fighter has at most one active, so `abOf(side)` = `actives[0]`. Effects aim at `dogBox()` (the sprite's
  current box, so they follow a jumping dog). Mythic/Legendary: `auraInit` (classes `aura-leg`/`aura-myth`, `.lrays`,
  `.mring`), `introFx` (drop-in, pillar, banner `.leg`/`.myth`, `S.fanfare`, blocks input ~1.3 s), `auraTick` sparkles.
  v29 sounds (all WebAudio synth in `S`): `chomp`, `leap`, `land`, `crowd` (arena/club only), `ko`, and one per
  signature move (`thunder`, `choir`, `stampede`, `rocket`, `dip`, `crash`, `splash`, `prism`, `twin`, `munch`, `matrix`,
  `runes`, `voidHum`, `alchemy`, `ward`, `crystal`, `charge`).
- **Look since v34 (owner's own work, 21 Oct)**: fight backdrops are pixel-art plates `public/art/<scene>.png` (served by
  `server.js` `ART`), `SCENE_ART`, `FIGHT_SCENES` rotate per ranked/casual fight (`nextFightScene`), arena/club fixed; `scenery()`
  = plate + a few live bits + vignette; `ambNew` particles per scene; fighters sit in `.ring3d > .fighter > .rig > img`
  (bob on `.rig`); moves use `pose(side, KEYS, ms)` (CROUCH, TAUNTP, WINDUP, RECOIL, LIFT, DODGEP, HURT, THROW, SLAM);
  `.lglo/.mglo` auras; menu screens get `body.home` (dark). **Kennel** = dog tabs `ktab` + one open dog `kdetail`
  (`kSel`/`ba_ksel`, bond paths + ⚔️ fight button `.kfight[data-f]`), `kennelList`, trainer strip `.kstat`, fold-outs
  `fold(key, title, body, open)` (`FOLD` keeps open state); pickers elsewhere `.pick.tiny`. **Ladder** = all active players (`/ladder` → `all`, `LADDER`, `ladderRender`, `.lbox` scroll, sort `ba_lsort`); **packs** open on tap (`PKOPEN`, `packDetail`, `/packs` → `members`). Screenshots + checks: `tools/test/ui-shots.mjs`.
- **Replays (v31)**: every finished non-demo fight is recorded unless the player opted out (`SAVE.data.tvOff`, kennel
  button, server blob `tvoff`): `REC.cur` in `startFight`, `recRolls` wraps `resolve` in `go()` and keeps the engine's
  `Math.random` draws (rounded to 1e-6 and *used* rounded, so `rollsReplay` reproduces the fight exactly), `recSend` in
  `play()` → `/api/replay`. Club duels are recorded by the server in `clubFinish` (seeds). Stored as `FILES` json
  `replay:<id>` + index blob `replays` (600; 80 in the blob without FILES). Names come from the server, never the client.
- **Bark Arena TV `/tv`** (`tvBoot`, `tvLoop`, `tvPlay`, `tvBoard`; `tvMode`, `TV.theme` overrides `stageTheme`; `play()`
  returns early in tvMode): replays back to back with overlay, ladder card every 4 fights, exhibitions when empty.
  800×450 CSS px. `tools/stream/setup.sh` = optional 24/7 YouTube stream from a VPS (Xvfb + PulseAudio + ffmpeg RTMP);
  not in use — the owner chose Shorts.
- **Shorts since 13 Oct (owner's YouTube review)**: `/clip` = cold open (decisive round first, zoom `.clipzoom` on the dogs
  + freeze, "⏪ HOW DID WE GET HERE?" `.cliprw`, 3 rounds before it, the same round again → loops), 10–14 s, `WAIT_K` .85/.8,
  big line ≤ 5 plain words from `clipHooks` (ids, `&avoid=`), `CLIP_TIER` (no Bond/Mythic/Epic on screen), question `.clipask`
  at the end, no end card for the recorder; both dogs shown from the first frame (`inbound` removed before the cold open, factory also forces it — v34.2 fix); `&fmt=leg&leg=n` / `&fmt=boss&boss=n` / `fmt=champ|hp1`. Factory: 1 a day,
  format by weekday (Mon champ, Wed leg, Fri boss, Sun hp1, else fight; `FORMAT=`), rotating title templates (`titles()`,
  state `titles`/`hooks`/`leg`), description without links, 4–5 tags, no #Shorts. The text below describes the older
  layout where it differs.
- **Shorts clips `/clip`** (`clipBoot`, `clipDry`, `clipDrama`, `clipHook`, `CLIP`): one fight in portrait 450×800 CSS px
  (recorded at 720×1280, encoded 1080×1920), hook line on top (from the fight: upset, comeback, Legendary, Club, final,
  big hit, KO), end card "Mint your fighter · scrappyxrp.fun/barkarena · link in bio". Opened by a person (Discord highlight link) it shows a "▶ Watch the fight" button first and "Watch again" / "Play Bark Arena" on the end card; the recorder (`navigator.webdriver`) calls `CLIP.go()` and sees neither (v32.1). `?id=<replay>` or exhibitions
  (best of 40 drawn ghost fights by `clipDrama`, +4 for an underdog win; 75 % star vs small dog). `WAIT_K = .8` speeds it up.
  Apps' UI zones (top 8 %, bottom 20 %, top-right icons → hook padded right) kept free. **`&v=tt` = TikTok/Reels cut**:
  only the last 4 rounds (earlier ones resolved off screen), `WAIT_K = .7`, no crypto words or wallet tags on screen,
  end card "Follow for daily fights · Play free · link in bio"; YouTube cut keeps the NFT/XRPL end card.
- **Shorts factory** (`public/kit/factory.mjs`): runs daily at 05:10 UTC on **GitHub Actions**
  (`.github/workflows/shorts.yml`, secret `ADMIN_KEY`, state of used fights in an actions cache; schedules only run from
  the default branch). VPS alternative: installer `public/kit/shorts.sh` (served at `/kit/*`, systemd timer). It picks the best replays of the last 36 h (else
  exhibitions), records via CDP screencast + WebAudio tap (headless, no X/Pulse), quiet chiptune bed (`MUSIC=0` off),
  ffmpeg loudnorm −14 LUFS, uploads mp4/jpg/json to `/api/admin/clips/upload`. **Two cuts per fight**: `<tag>.mp4`
  (YouTube, chiptune) and `<tag>-tt.mp4` (TikTok/Reels, no music so the owner adds a trending sound). Selection favours
  underdog wins (+6), close fights, one Legendary vs a smaller dog; Club and Legendary-vs-Legendary rank lower (week-1
  YouTube data: underdog clips ~1.2k views, L-vs-L/Club 270–390). Captions: YouTube title/text with the NFT/XRPL pitch
  (`?src=yt`), TikTok + Instagram texts **without crypto words** (TikTok throttles finance/crypto), comment per platform.
  Owner's wish: **real players' fights** — today's best, else unused real fights of the last 7 days, exhibitions last.
  Texts are written from the fight (`story()`: upset / comeback / final / club / big bite / KO / Legendary / fight / draw →
  "<winner> took down <loser>", HP, round, rarity, bond) with matching hashtags (`STORY_TAGS`, Legendary name as a tag)
  and a question for the pinned comment about that very fight. The owner posts by hand.
- **Funnel**: website `barkarena/index.html` reads `?src=`, shows a welcome banner, a "Get your fighter" section with
  the xrp.cafe mint embed (public mint is live), pings `/api/public/hit` (sendBeacon, text/plain = no preflight),
  appends `src` to game links; the game stores the first `?src=` (`ba_src`) and posts it once per wallet (`/api/src`).
  `?demo=1` opens the game in demo mode. `/admin` → "📈 Reach".
- **Fair play (v32)**: ranked + live arena fights are refereed by the server (`FIGHTS` map, Node only): `fightStart` rebuilds
  both dogs (`fighterDog` = own / borrowed / starter, `rivalOf` = other player's dog by `rid`, Legendary, or collection
  token; bond ≤ cloud save + 1, page adopts the server's levels if they differ), `fightRound` = `ENGINE.round` with a fresh
  seed → page `resolveSeeded`, compares HP (mismatch → `/fight/abort` desync). Client: `VF`, `vfStart`, `vfRound` in
  `go()` (async), `vfAbort`. Ghost tournaments: `fightGhost` (`ENGINE.ghost`, seeded AI vs AI). Verified week in blob
  `fair:<week>` (`fairRow` seeds from the existing ladder row); `postStats` → `fairCap` (+60 XP, +2 wins, +1 streak) from
  `FAIR_SINCE`; `FAIRPLAY=off` disables. Admin "🛡️ Fair play" (`adminFair`). Desync = engine/def mismatch, not cheating.
- **Bond paths (v32)**: `BOND.alt` {4: snap = Iron Guard (guard snaps back 3), 8: swift = +1 starting energy}; per dog
  `SAVE.dog(id).path = {4:'a'|'b', 8:…}`; `build(def, lvl, bonus, path)`, `perksAt/hasPerk(l, id, path)`; kennel `pathCard`;
  path travels with arena rivals (`/arena/rivals` `path`), Club (`clubFighter`), replays (`P.path/E.path`).
- **Weekly boss (v32)**: blob `boss:<week>` {n (Legendary, rotates by week), name, max, hp, dealt, by, day, down, killer};
  `bossHit` from `fightDone` (damage = rival's lost HP, cap 500/player/day), `bossDown` → `bonusAdd` +3 to all hitters, chat,
  Discord, achievement `bossfall`. Next max = 1.1 × last dealt (2,500–60,000). Client `BOSS`, `bossLoad`, `bossCard`
  (arena tab), `bossLine` (result). Website section `#boss`.
- **Achievements (v32, v35, v36)**: `ACH` (30) + **weekly badges** `WEEKLY` (3 a week via `weeklyThis`, ids `wk:<week>:<c>`, `weeklyTrack` after each ranked/arena fight, server `achOk`), `SAVE.data.ach`, `achScan/achUnlock/achSync/achToast/achCard`; server blob `ach`
  (`achGrant` for podium in `weekFrozen`, recruiter in `refCheck`, bossfall); ladder rows `ach` = count.
- **Invites (v32)**: `?ref=<name>` (game `ba_ref`, website passes it on) → `/ref` POST once (`refSet`: only players
  without any fight yet); `refCheck` after each `/stats`: friend holds an own Scrappy + 5 fights → `bonusAdd` +3 both,
  Recruiter. Blob `refs`. Kennel `refCard`.
- **Lending market (v32)**: blob `lendmarket` {id: {id, owner, dog, days, note, at}}, max 3 per owner (`MARKET_MAX`);
  `marketOf` drops sold dogs and hides lent ones (listing stays, back after the loan); `marketTake` = a normal loan
  (`market: <listing id>`). Client `marketCard` (non-holders without a borrowed dog, also over a starter), listing row
  in `lendCard` + “On the market now” list with Borrow buttons for holders (v32.1, `.mkview`, hidden while borrowing), wiring `data-take` / `data-unlist` / `#mkList`. Images via `/public/dogimg?t=`.
- **Starter dog (v32)**: `starterOf(env, a, create)` — no own tokens → a treasury piece (`treasuryList`, issuer's
  non-Legendaries, shared by hash) or a collection token, 7 days, once (blob `starters`); shown as a borrowed dog
  (`lendInfo.in` with `starter: true`, `ownerName` "the Scrappy team"); `buildResults` marks `starter` and skips them
  for prizes (`starterWeek`). Client: starter card in `lendCard`, "went home" card in the empty kennel.
- **Discord (v32)**: `discord(env, text)` (env `DISCORD_WEBHOOK`, fire and forget): `weekFrozen` (results + new boss,
  only for last week), `tick` (daily summary from blob `daily:<day>`), `bossDown`, open Club challenges (KV throttle).
  `worker.scheduled` runs `tick` every 5 minutes from `server.js`. Fights: `discordHighlight` (from `replayKeep`: upset /
  arena final / Club, link `/clip?id=`, KV throttle 30 min + 8/day) and `discordClip` in `server.js` (clip of the day as
  a video attachment when the factory's `.json` lands, `DISCORD_CLIPS`/day, state `DATA_DIR/clips/.discord.json`).
- **Scrappy Dash (v33, gates v39)**: tab always shown; two looks picked by the player (`DASH.skin`, `ba_dashskin`, `.dskins`): **Rocket opens 1 Nov 2026, Sleigh 1 Dec** (`DASH_OPENS`, `dashOpensOf`, `dashSkinOpen`; worker `dashOpens`/`dashIsOpen`). A locked look = the whole Dash page blurred (`.dwrap.locked > .dbody`) under a sticky `dashLock` panel (live ticker `#dashTick`/`dashTickHtml`, re-renders at zero, tester code → `/public/dash/code`, stored `ba_dash_code`, `dashTester`/`dashCanFly`); test runs `G.test` → server `run.test`: replayed, never booked, no bond XP; team wallets test without code. **Guests (v40)**: `dashGuest()` (no token) → `/public/dash/start` with `dashGuestId()` (`ba_guest_id`), result card name field `dashGuestPost`/`dashGuestSend` (`ba_guest_name`), rows `guest: true` → GUEST tag; prizes skip guests (`prizeable`), test `tools/test/dash-guest.mjs`. Rocket = ranking only: own boards `rdashday:`/`rdash:` (`dashBoardKeys`), no calendar/prizes; Sleigh keeps `dashday:`/`dash:` + Advent. `/dash/board?skin=`, `/public/dash?skin=` (board `skin`; page `dashLoad` per look). Website `#dash` from 1 Nov (Rocket text until December). Sleigh hangar dressing: `dashXmasHero` (plates `.xsky` scrolling, `dashSleighUrl` flyer, `.xlights`), `dashWreathUrl` wreaths via `--wreath` (hero `.xwr`, card `:after`), `.dwrap.xmas` (snow, snow caps, candy-cane advent, wrapped doors). Tab `dash` (also path `/dash`), one-tap endless runner in a canvas (`DASH`, `dashView`, `dashPlay`,
  `dashStep`, `dashDraw`, `dashOver`; logical 480×300, 340×300 on phones). Hold = climb, tap < 180 ms = drop (`dashDrop`;
  the tap that starts a run never drops, `startPress`). Gifts keep the sleigh's speed (fall straight down on screen) into
  glowing chimneys: 25 × combo (≤ 5); a wasted gift breaks the combo. Speed `150 + 4.2·t` (max 420). v39.2: **stomp** (falling onto a foe from above: gone, bounce, +20, `ev('stomp')`, `s.stomps`), foe hit box ±17×±11, foes every 3–5 s, tall chimneys end at y ≥ 115 (max 38 %), shield star every 12–18 s; pilots `tools/test/dash-ai.mjs` (casual / stomper / human / planner, `HTML=` to compare builds). No safe lane at the top: `s.hi` (time above y 70) → more crows aimed at the sleigh's height + sky foes `f.sky` (snow owl / comet, `K.hawk`, ❗ warning at the edge) — balance check `node tools/test/dash-camp.mjs`. Free, no tickets;
  weekly board on the server; bond XP score/150 (≤ 15/run, ≤ 40/day, `SAVE.data.dash`, own dogs only). `menu()` returns
  early while a run is on screen (`DASH.g`). Skins `DASH_SKIN.sleigh|rocket` (player's pick; default = sleigh once open, env `DASH_THEME` overrides the default, `?dash=` picks). Sleigh dressing: `dashDeco` (per house: lights `DASH_BULBS`
  + blink mode, icicles, garland, smoke, window roles lit/dark/candle/tree/person/star/wreath), `dashWindow`, aurora,
  shooting stars (`G.shoot`), moon halo — visuals only, never in collision boxes. Milestones: `dashScoreMs` (`DASH_MS_LIST`), every 10th coin,
  every 5th delivery, first ×5 → `dashCelebrate` (glitter `fx` kind `glit`, banner queue `G.bq`, `G.glow` trail, `G.flash`,
  `S.dashJingle`); `dashGlint` = small burst on pickups. $SCRAP coins are only a picture. Website section `#dash`.
  **Deterministic sim** (`//@dash … //@/dash`: `dashInit`, `dashSimStep`, `dashReplay`, seeded `dashRng`, fixed `DASH_TICK`,
  no Math.sin/random — keep it that way, or browser and server disagree → `desync`): the page keeps visuals in `dashOn`
  (event hook), records inputs `G.inp` [tick, code] (1 press, 0 release, 2 drop; sent as tick deltas), gets the seed from
  `/dash/start` (`dashFetchRun`, next one prefetched on the result card). Close calls +15, HUD target from today's board
  (`dashTargets`, "PASSED …" banner). **Advent Dash**: 24 days from `DASH_ADVENT`, daily winner(s) + overall = daily bests
  summed (`dashOverall`), team skipped; frozen 30 min after a day (`dashResult`), prizes via `/admin` like weekly ones
  (`myPrizes` adds `label`). Client `dashAdvent` (calendar: future doors blurred + 🔒, today a gift box `data-advopen` → `ba_adv_open:<day>`, `DASH.justOpened` reveal; overall prizes rarity only), boards today/yesterday/overall or week.
  **Scrappy bonus**: own dog only (holdings, checked at `/dash/start` → `run.bonus`), by rarity `DASH_BONUS` Common 5 … Legendary/
  Mythic 10 %; booked = `floor(raw × (100 + bonus) / 100)` (`dashBoosted`; page `dashFinal`, HUD/targets/milestones use it,
  `/dash/end` gets the raw score to compare with the replay). Overall prizes per place `A.grand` → winners `want`, admin pre-pick.
  Board `advent.days[].prize` (plan) / `.won` {name, score, token, status, key, place}, `grandPrizes`, `grandWon`; client doors show the
  prize image (`dashImgUrl` → `/public/dogimg`, future ones blurred), `todayCard`, `.agrand`; prize cards also in the Dash tab.
  Website `dashPrizes` + `claimPrize` (modal, polls `/public/dash/claim?uuid=`). `treasuryFree` = issuer pieces no prize used yet.
- **Pixel FX engine (v41)**: fights = `fxInit` → `loop` → `fxStep`; back canvas `.fxb` + front canvas; `PUP.l/r` = live dogs drawn into `canvas.live` in `.rig` (`liveStep/liveDraw`: springs, blink, light, flash, shadow; head assembled flat in `L.hd` first, else seams show), `CAM` (`camPunch/camStep`), `hitStop`, `slowMo`, `LOOK` per theme, `wx*` weather, `drawMark` kinds incl. `fang` (bite). `RM` → none of it, old `.hitw` flash. Rocket Dash = `dashVis` (per frame), `dashSpace`, `dashBaseLife`, `dashFoe3`, `dashFx3`, `dashRocketDraw`, `dashBoom`, `G.wreck`; shaded balls `dashBall` cached via `dashMk` in `DASH_SPR`; hangar `dashHeroRun` (own sim, never booked). The Dash section must stay self-contained (standalone build). New art → bump `?v=` in `dashArt`. Look check: `node tools/test/fx-shots.mjs <scratch> <outdir> [fight|dash|all] [desk|phone]`.
- **One pixel grid (v42)**: `PoseKit` (poses from the NFT's own 96 px sprite: idle, crouch, leap, open, hurt, taunt, bark, ko; Legendaries lean only), `FXU` = CSS px per dog pixel (whole device steps), fx canvases low-res + `image-rendering: pixelated`, `pixBand/px/pixIcon/drawFlame`; no soft glows, no fractional `scale` on dogs. Dash world is drawn on low-res `G.lo` (`dashDraw`), texts/HUD sharp on top (`dashOver2`); `dashPix` = quantised cached sprites, `dashDog3`, `dashSleighCrash`, result card 1.2 s after a crash. Default look `dashTheme`/`dashXmas` (worker) + `dashAfterXmas` (page): Sleigh for 27 days from its opening, else Rocket. Clip layout: stage 540 px, dogs 240 px, link pill `.clipfoot b`; recorder DSF 2.4 = native 1080×1920.
- **Dash art (v38)**: painted plates `public/art/dash-<skin>-<sky|far|mid>.png` (`tools/dash/plates.mjs`; `dashArt`, `dashBack` with fallback `dashBackOld`, `dashTile` parallax .06/.2), houses pre-drawn per house `dashHouseArt` → `h.art` (live: `dashWindow`, lights, smoke, arrow in `dashFront`), sprites as pixel maps `dashPx` (`SPR_SLEIGH`, `SPR_ROCKET`, `SPR_GIFT`, `SPR_CANE`, `SPR_BONE`, `SPR_STAR`, `SPR_CROW`, `SPR_OWL`, `SPR_ROCK`). Visual only, never in the `//@dash` sim.
- **Standalone Dash (22 Oct)**: `node tools/dash/standalone.mjs <out.html>` builds an offline one-file Scrappy Dash (the page's CSS, `DATA` demo dogs, `S`, the `//@dash` sim and the Dash UI cut by markers + stubs; own hangar `menu()` with skin switch, best score in `localStorage`). No server, no rankings.
- **Bond travels with the NFT (fix 12 Oct)**: blob `bonds` {nftId: {lvl, xp, w, l, path, by, at}} — `bondRecord` from `savePut`
  (only dogs the saver holds and is the newest holder of, by holdings `updated`; a new holder's lower save doesn't overwrite
  another trainer's higher entry), `bondCarry` in `kennel()` → `carry` for dogs trained by someone else (`bondSeed`: before any write or read,
  each dog is looked up once in `saveAll()` for the most trained copy, `scanned` flag — the save upload on sign-in runs before the kennel). Client `bondAdopt` (takes the higher bond, `WALLET.bondNote` card in the kennel).
- **NFT pictures are checked (v35)**: `imgOk` in `serveImg` (server, before caching/serving; a bad cache copy is refetched) and `imgComplete` in `imageFor` (page) — a gateway can send a cut-off picture with status 200.
- **Share card (v36)**: `shareCard(kind)` → `cardData` + `cardDraw` (canvas 1200×675, Press Start 2P, `cardFit`, scene plate, rarity glow) → modal (`.cardbox`, share sheet / save / copy text `cardText`). Kinds `week` (kennel `#cardWeek`, rank from `LADDER.j`), `last` (week results `#recapCard`), `win` (result screen `#cardWin`, P/E). Link `cardRefUrl()` = `?ref=<name>`. Test `tools/test/card.mjs`.
- **Welcome pack + comeback (v36)**: `SAVE.welcome(named)` (from `welcomeCheck`, kennel render + load): new save (no fights, no trainer XP) → `d.welcome={from}`; `welcomeOn()` = first 3 UTC days → `award` doubles **bond** XP (`out.welcome`); checklist name + 3 fights + pack → +3 tickets (`w.paid`). Comeback: `d.lastFight` (stamped in `award`, fallback `updatedAt`) ≥ 7 days → +5 tickets once (`d.comebackAt`). Cards `welcomeCard`, notes `WALLET.welcomeNote/comebackNote`.
- **Boss extras (v36)**: kennel line `bossMini` (tap → arena); worker `bossMark` at 50/25 % once (`b.told`) → chat + Discord stats.
- **Revenge (v36)**: result screen after a ranked loss `#revenge` → same `E.def`, level clamped to `rivalBand`, 1 ticket.
- **Pack chat (v36)**: `/chat?ch=pack` / POST `{text, ch:'pack'}` → blob `chat:pack:<id>` (`packChatLoad`, `myPack`), shared mute/rate limit; `/admin/chat` returns `packs`, del takes `ch`. Client `CHAT.ch`, `CHAT.P`, tabs `.chtabs`, seen per pack `ba_chat_pseen:<id>`.
- **Trait album (v36)**: `albumAdd(id)` from `award` (ranked/arena; all traits of the dog, not Legendaries) → `d.album {traitId: day}`, `d.albumDone {layer: day}` +2 tickets per full layer (`ALBUM_LAYERS`, `ALBUM_REWARD`); `albumCard` fold; ach `album50/albumset/albumall`.
- **Rules v2 (v37, competition)**: engine `RULES` (2; replays without `rules` → 1 via `repRules`): active abilities recharge 2 rounds after a cast (`abReady`, `abSpend`, `f.cd`, `AB_CD`; `moveOf` turns a not-ready ability into a guard; button `abWait`), a guard halves "through a guard" damage (Lightning, lasers). Reason: through-guard damage abilities won 83–93 % in simulation, everything else 10–42 % (see RELEASE.md v37). **Hot streak** `heatOf(cur)` = ⌊streak/5⌋ (max 3): `rivalBand(l, cur)` +heat, rarer/Legendary draws in `pickOpponent`, rival `heatUp` +2 HP per step (`HEAT_HP`), +5 XP per step on a ranked win; server: `rivalOf` + `fightStart` from `fair.cur`, returns `heat`, `F.heat` in `fightDone`; replays store `E.heat`. Test `tools/test/v37.mjs`.
- **Glitch hit (v38.1)**: drain traits carry `glitch: [2, 4]` → in `resolve` (`case 'drain'`, RULES ≥ 2) a sure 2–4 hit after the steal. Balance check `BYACT=1 node tools/test/kit-sim.mjs public/index.html 2000 10`.
- **Cut-out (v37)**: `cutout()` = border flood (tolerance 26) + palette sweep (exact background colours outside `silCore()` — SIL shrunk 3 px — unless the core uses them) + component filter; cache version `ba_cutv` = 2 drops old cut pictures. Check `tools/test/cutout.mjs` (`OLD=<old index.html>` compares).
- **Challenge links + careers (v43)**: `pages.js` = server-rendered `/dog/<n>` (`dogPage`), preview tags for `/vs/<n>` (`vsPage`: game page + `<base href="/">`) and PNG cards `/card/<dog|vs>/<n>.png` (`cardPng`, zlib + 5×7 font, NFT picture ×6, no deps); routes in `server.js` `dogRoute`. Worker: `dogBase` (token → holder, bond), `dogPublic`, blob `career` (`careerMut`, `careerFight` from `fightDone`, `careerReplay` pins the 5 best recordings, `careerWeek` from `weekFrozen` via `fair` rows' `dogs` XP per token, `careerSeed` once from existing replays), `bonds[].past` = earlier trainers. Guest fights: `vsStart/vsRound/vsDone`, `VS_LOANERS`, `VS_XP`, `VS_CAP`; owner paid through the defence queue (`guest: true`). Page: `VS`, `vsBoot/vsView/vsFight/vsResult`, kennel `dogLinks`/`dogShare`. Test `tools/test/career.mjs` (`PXFONT=<woff2>` optional).
- **Hall of Fame (v36)**: `/api/public/fame` (`publicFame`, 26 weeks, frozen ones only) → website `#fame`.
- **Recaps**: daily recap when tickets are 0 and all 3 tournaments used; weekly results on the first visit of a new
  week (only for players active in the week that just ended).

### Version history (what was fixed and why)
v1 kennel showed 0 NFTs → ipfs.io returned **429** from Hostinger's shared IP → gateway fallback, disk cache,
browser fallback, parallel gateway race (v2–v3) · v4–v5 rivals from the whole collection, never players' dogs ·
v6/v11 arena limit (now 3 tournaments/day) · v7 packs made real on the server (were seeded fake numbers) ·
v8 daily recap · v9 weekly results · v11 streak inflation fixed (casual wins + per-dog arena counting) ·
v12 playtest fixes ("Fight again" re-used the same rival; demo dogs leaked in; recap for newcomers) ·
v13 exploit fix (always-bite won 77%) → pattern-reading AI + guard snap-back; recap counted abandoned tournaments ·
v14 one-pack-a-week rule, losses tracked, full pack stats table · v15 `ACCESS_KEY` gate · v16 `/api/public/board` · v17 wallet chooser + Joey extension sign-in · v18 Joey app over WalletConnect (confirmed working live by the owner) ·
v19 cloud saves + `/admin` · v20 real arena rivals + player names · v21 arena defence XP · v22 "buy this rival" link ·
v23 server fight engine + Fight Club beta · v24 week close: results hash on the XRPL + treasury prizes · v25 lending · v26 no tickets into a new week · v27 animated backdrops + fight effects · v28 bites, signature-move effects, Mythic/Legendary entrances · v29 sounds for all of it ·
v30 (after week-2 data: players won 76 %, top players 95 %) learning opponent AI scaled by bond, team wallets out of prizes/packs,
in-game chat, open Club challenges, borrow requests, kennel bond ranking, name nudge, prizes pre-picked by rarity ·
v31 fight replays, Bark Arena TV page, Shorts clips + daily factory (GitHub Actions), website funnel (welcome, mint section, source tracking) ·
v31.1 hotfix: new holders got only 5 tickets on day one → `SAVE.registerDogs` tops up + automatic day-one bonus (`bonusAuto`) ·
v31.2 Shorts in two cuts (YouTube + TikTok/Reels without crypto words), real players' fights first, captions written from the fight ·
v32 (package for Mon 19 Oct) server-refereed ranked/arena fights + capped stats, bond paths, weekly boss, achievements,
invites, starter dogs, Discord webhook; fix: `TEAM` env never reached the API ·
v32.1 (9 Oct) /clip watch link plays for people (play button), ladder TEAM/🏅 tags fixed, holders see and may borrow
from the lending market (1 dog at a time) ·
v31.3 (package for Mon 12 Oct) Joey Wallet first + "⭐ Recommended" in game/website, "BOND n" label on dog cards readable again
(`.pick span` had overridden `.lvl`'s white text), link page `/links/`.

v33 (package for Mon 19 Oct) Scrappy Sleigh/Rocket Dash mini game + weekly Dash board.

v34–v36 (one package for Sun 25 → Mon 26 Oct): owner's new look + compact kennel,
bond 20 + tougher rivals + arena of the week + weekly badges, picture check, share card, welcome/comeback, boss alerts,
revenge, pack chat, trait album, Hall of Fame.
v37 (same package, `bark-arena-game-v37-komplett.zip`): abilities recharge 2 rounds + a guard halves beam damage, hot streak.
v38/v38.1/v39 (same package, `bark-arena-game-v39-komplett.zip` + `scrappyxrp-website-v39.zip`, live since 26 Oct): painted Dash art, glitch hit for drain traits, Dash looks Rocket 1 Nov / Sleigh 1 Dec with tester code, Advent doors to open.
v40 (package for Mon 9 Nov): guests (no wallet) on the Dash rankings with a name, never a prize.
v40.1 (package for Mon 7 Dec): Dash sprites rebuilt per run / after a lost canvas context (`dashSprFresh`, `dashSprLost`) — the sleigh had vanished for the owner.
v41 (package for Mon 28 Dec): pixel FX engine for fights + new Rocket Dash visuals (rules and sims untouched).
v42 (package for Mon 28 Dec, replaces v41): pixel poses, all effects + Dash in one pixel grid, sleigh crash, clips with bigger dogs + link, Rocket default from 28 Dec.

v42.1 (28 Dec, replaces v42; also in v43): the Sleigh is out of the game after Christmas (`dashSleighOut` / `dashAfterXmas`, test `dash-out.mjs`); Advent prizes stay claimable.

v43 (package for Mon 28 Dec, contains v42.1): challenge links for guests + a career page and preview picture for every dog.

### Where things stand
- **Live (backup 2 Nov):** game **v39** + website v39 (uploaded for the week of 26 Oct; Rocket Dash open since 1 Nov). Earlier: v34 komplett + v34.2 hotfix (24 Oct); v32 (uploaded early by the owner on 9 Oct, incl. v31.3 + lending market + Discord channels); the stats
  cap (`FAIR_SINCE`) only starts with the week of 2026-10-19, the referee already books verified fights. Shorts factory daily on GitHub Actions.
  **v32.1** handed over on 9 Oct as `bark-arena-game-v32.1-komplett.zip` + `scrappyxrp-website-v32.1.zip` (barkarena
  page) — not yet confirmed live by the owner.
- **Next package:** `RELEASE.md` (top section = what goes up at the next Monday, with upload steps). `HANDOFF.md` = how
  to run the test harness.
- **Videos:** how-to-play tutorial (7:00, 1080p) recorded by `tools/test/tutorial.mjs` on `tools/test/tut-mock.mjs`
  (real game + website on a mocked ledger, chapter cards, captions, chiptune) → `bark-arena-tutorial.mp4` +
  `chapters.txt`. Re-record after UI changes: `CHROMIUM=… FONTS_DIR=<woff2 dir> node tools/test/tutorial.mjs <outdir> ffmpeg`.
- **Socials:** YouTube `@Scrappyxrp` (Shorts + tutorial), TikTok `@scrappy_xrp` (bio: "Cute pixel dogs. Real fights. 🐾
  New battle every day · Play free ⬇️", no crypto words), X `@scrappyxrp`, Discord. Bio links point at
  `scrappyxrp.fun/links/?src=<tt|yt|x|dc>`.

### Testing locally
Offline harness with mocked XRPL/IPFS/Xaman + Playwright lives in **`tools/test/`** (see `HANDOFF.md` for usage). ```bash
ISSUER=rI PORT=3000 DATA_DIR=/tmp/ba node server.js      # starts; XRPL/IPFS calls need internet
node --check server.js && node --check worker.js
```
For offline tests, wrap the server in a script that replaces `globalThis.fetch` (fake `account_nfts` from
xrplcluster/ripple.com and fake IPFS JSON/PNG), forge a session token with the `session.secret` from `DATA_DIR`
(HMAC-SHA256, see `mintSession`), put `{token, account}` into `localStorage.ba_session`, and drive it with Playwright.
Always syntax-check the inline game script after editing `public/index.html`.

### Known limitations / open decisions
- Since v32 ranked/arena results are refereed and the ladder is capped at the verified week. Left open: the rival's AI
  runs in the page, so a hacked page could make its own rival play badly ("rival throws" rate in the admin flags it);
  quests, defence and lending XP are bond/trainer XP only, not ladder XP. The referee needs the Node host (memory).
- The AI memory lives in the player's save: clearing it (Reset progress / new device without cloud save) resets what the opponent learned.
- Chat is polling, not push (4 s); no private messages; moderation = admin delete/mute only.
- Replays are uploaded by the client: dice could be faked to make a fake fight appear on TV/Shorts (only cosmetic).
- YouTube/TikTok uploads are manual: automatic posting needs Google's API audit / TikTok app review (owner decided: post by hand).
- First day gives 5 starting tickets + the daily grant (max 15). The grant is set before the wallet is read; `SAVE.registerDogs` (after the kennel loads) tops up the difference once per day (`d.grantDay`). v31.1 fixed new holders getting only 5.
- Fight Club duels live in server memory (`DUELS`): a server restart drops open/running duels (records are kept).
  The D1/Cloudflare path has no shared memory across isolates, so the Club is Node-only for now.

---

## Website (scrappyxrp.fun)

- **Main page** is a built React/Vite + Tailwind app. We don't have its source — only the build.
  `website/index.html` now loads **`/assets/index-scrappy-v3.js`**, a patched copy of `index-lzWr3Fc6.js`
  (originals kept in `website/assets/`). Patches (search for these in the bundle): collections array `te` got a
  first entry `pixel-scrappy` (items 5000, `floorXrp:null` → shows "see xrp.cafe"); image map `jd` supports
  `img` + `pixel` (#259, pixelated); grid `sm:grid-cols-2 lg:grid-cols-3`; eyebrow "Three collections on xrp.cafe";
  **Whitelist removed** from the menu array `de` and the footer; **Bark Arena** (`/barkarena/`) added to the menu array
  `de` and the footer (v3). If the site is ever rebuilt from source, redo these there.
- **`website/pixelscrappy/`** — collection page (static HTML). Added: animated pixel-lettering hero "PIXEL SCRAPPY"
  with #259, nav, whitelist link removed. `pixel-title.js` renders `.pxtitle[data-px]` as SVG from a 5×7 bitmap font
  (A–Z, `$`, `!`), text kept for screen readers, animation off with reduced motion. `scrappy-theme.css` copies the
  main page's look (white header with ink rule, sticker cards with 2px ink border + hard shadow, pill buttons, dotted
  paper background) — load it after a page's own styles.
- **`website/barkarena/`** — game page at `https://scrappyxrp.fun/barkarena/`, **public**: indexable, canonical + OG tags,
  linked from the main page (menu + footer) and the pixel page (nav, footer, "Your Pixel Scrappy can fight" banner). Live leaderboard from `https://game.scrappyxrp.fun/api/public/board` (this/last week, refresh 60 s),
  detailed how-to-play and FAQ. Numbers in the guide mirror the game rules above — update both together.
- **`website/links/`** — link page (linktree alternative) at `https://scrappyxrp.fun/links/`: website, Bark Arena, both
  xrp.cafe collections (`scrappy`, `pixel-scrappy`), $SCRAP (issuer `rGHtYnnigyuaHehWGfAdoEhkoirkGNdZzo`, currency hex
  `7363726170…` = "scrap") on FirstLedger + DexScreener + the SCRAP/XRP AMM pool, Discord, YouTube `@Scrappyxrp`,
  TikTok `@scrappy_xrp`, X `@scrappyxrp`. Logo = the original (real) Scrappy, `links/scrappy.jpg`. `?src=` is passed on to the Bark Arena link.
- The `/whitelist/` folder on Hostinger should be deleted (no longer used).

### Open questions for the owner
- Current floor price of Pixel Scrappy (card shows "see xrp.cafe").
- Is the public mint over? Then replace the "Mint" section on `/pixelscrappy/` with "Trade on xrp.cafe".
- The game went public (Bark Arena linked everywhere). `ACCESS_KEY` must be removed on Hostinger; the gate code stays
  for a future closed test.
