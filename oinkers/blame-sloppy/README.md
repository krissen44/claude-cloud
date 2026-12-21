# Blame Sloppy – Sack Throw

Cartoon sack-throwing browser game for **oinkers.xyz**. Plain static site + one PHP file for the shared
leaderboard (no database, no build step, no npm).

| Path | What |
|---|---|
| `index.html` | The whole game (HTML5 canvas, inline CSS/JS, WebAudio synth sounds incl. the oink) |
| `assets/sloppy*.png` | Sloppy pixel sprite cut 1:1 from the original artwork (51×51 art pixels) + hat/no-hat parts for the hit effect |
| `assets/oink.mp3` | Real pig grunt for the Sloppy hit: "pig_grunt_09" by wwstudioswastaken, **CC0** (public domain), freesound.org/s/624341 (via the Lumina SFX library). A synthesized oink is the fallback if it can't load. |
| `assets/sack.png` | The burlap sack with the pig tail (cut out from the original artwork) |
| `fonts/` | Self-hosted Luckiest Guy + Fredoka (no Google requests → GDPR-friendly) |
| `api/leaderboard.php` | Shared leaderboard: GET = top list, POST = add a finished game to a player's total |
| `api/data/` | Created at runtime: `.htleaderboard.json` (protected by `.htaccess` and the `.ht` prefix). **Never upload / overwrite it** — it holds all scores. |

## Run locally
```bash
php -S 127.0.0.1:8080 -t oinkers/blame-sloppy
```
Opened without PHP (file:// or a static server) the game still works and keeps the leaderboard in the browser.

## Deploy (Hostinger)
Upload the contents of `blame-sloppy-hostinger.zip` into `public_html/` of oinkers.xyz (or into a subfolder,
e.g. `public_html/sloppy/` — all paths are relative). PHP 7.4+ (Hostinger default is 8.x).

## Difficulty
A round has 4 levels, one every 15 s (`CFG.LEVEL_EVERY`): candles get faster, more of them are red, they stay
shorter, more appear at once, and Sloppy hops more often and leaves sooner. The last 10 s are FRENZY on top.
All numbers live in `CFG.LEVELS`.

## Tuning
`CFG` at the top of the script in `index.html`: round length, points, combo cap, throw cooldown, frenzy.
Leaderboard limits + optional `ADMIN_KEY` (delete a name via `api/leaderboard.php?admin=KEY&delete=Name`)
at the top of `api/leaderboard.php`.
