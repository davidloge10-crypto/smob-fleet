# Fleet Readiness Terminal

A small self-hosted web app for an EVE Online corp. Corp mates log in with
**EVE SSO**, the app reads their trained skills from ESI, and you paste your
doctrine fits in EFT format. The dashboard then shows, at a glance, which
pilots can fly which fits — and for the ones who can't, exactly which skills
they're short and by how many levels.

## Why SSO (the thing you asked me to advise on)

You had two options for getting skill data in:

- **EVE SSO login (what this build uses).** Pilots click "Log in with EVE",
  authorize once, and their skills are pulled live from ESI. It's the official
  route, it stays current (one "Refresh all skills" click before a fleet), and
  nobody has to export anything by hand.
- **Paste-in skill exports.** Zero setup, but the data is stale the moment
  it's pasted and every pilot has to redo it constantly.

For a shared corp tool that's meant to answer "who can fly the doctrine right
now," SSO is clearly the right call — stale data defeats the purpose. The only
cost is a five-minute app registration, below.

## 1. Register an EVE application

1. Go to <https://developers.eveonline.com/> and log in.
2. **Applications → Create New Application.**
3. **Connection Type:** *Authentication & API Access*.
4. **Permissions / scopes:** add `esi-skills.read_skills.v1` (that's all this
   app needs).
5. **Callback URL:** must match `CALLBACK_URL` in your `.env` *exactly*.
   - Local testing: `http://localhost:3000/callback`
   - Hosted: `https://your-domain/callback`
6. Save, then copy the **Client ID** and **Secret Key**.

## 2. Configure

```bash
cp .env.example .env
# then edit .env and fill in EVE_CLIENT_ID, EVE_CLIENT_SECRET, CALLBACK_URL,
# and a random SESSION_SECRET (the file shows how to generate one).
```

## 3. Run

Requires **Node.js 18+** (uses the built-in `fetch`).

```bash
npm install
npm start
# open http://localhost:3000
```

That's it. Log in, add a fit on the **Fits** tab, and have corp mates visit the
URL and log in to link their characters.

## Hosting it for the corp

Any Node host works (a small VPS, Fly.io, Render, Railway, etc.). Three things
to get right:

1. Serve it over **HTTPS** and set `SECURE_COOKIES=true` in `.env`.
2. Set `CALLBACK_URL` to your public `https://.../callback` **and** register
   that exact URL on the developer site (step 1.5). A mismatch is the #1 cause
   of login failures.
3. The app stores everything in a single file, `data.sqlite`, next to the code.
   Back it up and put it on a persistent disk (not an ephemeral container FS).

Behind a reverse proxy (nginx/Caddy), forward to the app's `PORT` and pass
through `X-Forwarded-*` headers.

## How it decides "can fly"

For each fit it resolves every item — hull, modules, charges, drones — to its
EVE type, reads that type's required-skill dogma attributes from ESI, and keeps
the highest level demanded for each skill. A pilot can fly the fit when their
trained level meets or beats every requirement. It checks **skill
prerequisites only** — not CPU/powergrid/calibration fitting room. A pilot the
board marks green has the skills to online every module; whether the numbers
fit is still on them.

## Notes & limits

- **Abyssal / mutated modules** and anything ESI can't name-resolve are skipped
  with a warning when you save the fit (they have no fixed type to look up).
- Type/skill-requirement data is cached in `data.sqlite` after first lookup, so
  repeated checks are fast and easy on ESI.
- Any logged-in pilot can add/remove fits and unlink characters. If you want
  roles (e.g. only directors manage fits), gate the relevant `/api` routes in
  `server.js` — there's one obvious place to add a check.
- Access tokens auto-refresh. If a pilot revokes access or changes the app's
  scopes, they'll need to log in again.
- ESI etiquette: set a real contact in `ESI_USER_AGENT` so CCP can reach you if
  your app misbehaves.

## File map

| File | Purpose |
|------|---------|
| `server.js` | Express app: SSO flow + JSON API + static hosting |
| `esi.js` | ESI client: token refresh, skills, type & skill-requirement lookups |
| `fits.js` | EFT parser, requirement aggregation, the can-fly check |
| `db.js` | SQLite schema and queries |
| `public/` | The single-page frontend (no build step) |
