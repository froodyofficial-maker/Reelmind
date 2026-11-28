# 🎬 Reelmind

**Your own private, locally hosted IMDb-style movie recommender.** It learns what *you* like from five favourites and every 1–10 rating you give. Nothing is sponsored, and nothing comes from trending or "popular" lists.

- **Zero dependencies.** Just Node.js 18.17+ — no `npm install`, no database server, no build step.
- **Runs on your machine.** It listens on `127.0.0.1` only, and all data lives in `./data/` as plain JSON.
- **Multiple profiles.** Each person gets their own taste profile and recommendations, with an optional password.

## Quick start

```bash
cd reelmind
node server.js          # or: npm start
```

Open **http://localhost:4747**. On first launch, Reelmind asks for two free API keys:

| Key | What it's for | Where to get it |
|---|---|---|
| **TMDb** (required) | Posters, backdrops, cast, synopsis, trailers, keywords, discovery | [themoviedb.org → Settings → API](https://www.themoviedb.org/settings/api). Paste either the *API Key* or the *API Read Access Token*. |
| **OMDb** (recommended) | Real **IMDb ratings**, plus Rotten Tomatoes, Metascore, age rating and awards | [omdbapi.com/apikey.aspx](https://www.omdbapi.com/apikey.aspx). The free tier works; click the activation link in the email. |

Both keys are verified before they're saved. You can change them later in **Settings → API keys**. You can also supply them as environment variables, which override the stored keys:

```bash
TMDB_API_KEY=xxxx OMDB_API_KEY=yyyy node server.js
```

Then create a profile, pick **5 movies you love**, and your first recommendations are built from them straight away.

## How it works

### Your taste profile
Every movie you interact with becomes a signed signal:

| Action | Signal |
|---|---|
| One of your 5 onboarding favourites | **+1.0** |
| Rated 10 / 8 / 6 / 4 / 2 | **+1.0 / +0.5 / 0 / −0.58 / −1.0** (dislikes weigh slightly more) |
| Watchlist | +0.35 |
| Watched (unrated) | +0.15 |
| Not interested | −0.55 |

Each signal is spread over the movie's **genres, themes (TMDb keywords), directors, writers, top-billed cast, studios (a proxy for "style"), decade and language**. A few refinements:

- **Primary genres count more.** TMDb lists a film's main genre first, so incidental tags at the end of the list carry less weight.
- **Explaining away.** When you dislike a movie, the blame goes mostly to features you *don't* already love. Hating a horror-thriller teaches "less horror". It doesn't teach "less thriller" if your favourite films are thrillers.
- **Recency.** Recent ratings count a little more than ones from years ago, because tastes drift.

You can see everything it has learned, including what it's actively avoiding, on the **Taste** page.

### Where candidates come from (taste-driven only)
- TMDb "recommendations" for the movies you love most, which is a collaborative signal
- A separate discovery pass **for every genre you like**, with both an acclaimed pass and an under-seen pass. Genres you dislike and themes you dislike are excluded at the API level.
- Films from your favourite directors, actors and studios, plus films matching your strongest themes

There are **no** trending, popular, "now playing" or sponsored feeds anywhere in the pipeline.

### Scoring
`feature affinity + similarity to movies you loved + collaborative boost + quality (Bayesian vote) − similarity to movies you disliked − mainstream penalty − fatigue`

- Movies that are too close to something you rated badly, or that sit in a genre you avoid, are **dropped entirely**.
- Anything you've rated, watched, watchlisted or hidden **never appears in recommendations**.
- Picks you keep scrolling past slowly rotate out so you get fresh ones.
- "Match %" is calibrated against *your own* candidate pool. A median pick is about 75% and your top 5% are 96% or higher.

### Multi-genre balance
If you love, say, noir crime, cerebral sci-fi *and* anime, Reelmind doesn't hunt for sci-fi-noir-anime hybrids. Instead:
- **Top picks** is a weighted round-robin across *all* your liked genres. Each genre gets a share proportional to how much you like it, with a floor so smaller tastes aren't swallowed by your biggest one.
- Each liked genre also gets **its own row**, scored by your whole profile.
- Other rows: **"Because you loved X"**, **"From filmmakers you love"**, **"Hidden gems"**, and your **watchlist**.

### The feedback loop
Rate a movie (1–10) or mark it Watched / Watchlist / Not interested. Reelmind updates your profile instantly, and the movie disappears from your rows. A new batch is rebuilt in the background, so the home page has fresh picks the next time you look.

## Settings
- **Discovery slider**: from *Crowd-pleasers OK* to *Deep cuts only*. This sets how strongly heavily-voted blockbusters are penalised.
- **Minimum votes**: hide films with too few ratings to judge.
- **Profile**: rename it or add/remove a password.
- **Reset taste profile** or **delete profile**.

## Configuration

| Env var | Default | |
|---|---|---|
| `PORT` | `4747` | |
| `HOST` | `127.0.0.1` | Set to `0.0.0.0` to use it from other devices on your LAN (e.g. phone or TV browser). Only do this on a network you trust. |
| `REELMIND_DATA` | `./data` | Where profiles, ratings and API caches are stored |
| `TMDB_API_KEY`, `OMDB_API_KEY` | — | Override the keys saved during setup |

## API usage and caching
- TMDb details are cached for 3 weeks and lists for 3 days, on disk in `data/`. A first recommendation build makes roughly 200 TMDb requests. Later rebuilds mostly hit the cache and finish in well under a second.
- IMDb ratings are fetched **only for movies that scroll into view** and cached for a week. That keeps you comfortably inside OMDb's free 1,000 requests per day. If the limit is hit, Reelmind pauses OMDb calls for 30 minutes and shows TMDb scores in the meantime.

## Project layout
```
server.js            HTTP server and JSON API (no framework)
lib/recommender.js   taste profile, candidate generation, scoring, row assembly
lib/tmdb.js          TMDb client + disk cache
lib/omdb.js          OMDb client (IMDb ratings) + disk cache
lib/store.js         atomic JSON-file persistence
lib/auth.js          scrypt password hashing, session cookies
public/              single-page app (vanilla JS + CSS, dark UI)
data/                created on first run — your profiles, ratings and caches
```

## Backups and privacy
Everything is in `data/`. Copy that folder to back up or move your profiles. `data/db.json` contains your API keys, so don't share it. The app talks only to `api.themoviedb.org`, `image.tmdb.org`, `www.omdbapi.com`, Google Fonts (for the Inter typeface; it falls back to your system font offline), and YouTube (when you play a trailer).

---
*This product uses the TMDb API but is not endorsed or certified by TMDb. IMDb ratings are provided via OMDb.*
