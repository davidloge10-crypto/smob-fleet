'use strict';

require('dotenv').config();
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const session = require('express-session');

const db = require('./db');
const esi = require('./esi');
const fits = require('./fits');

const PORT = process.env.PORT || 3000;
const SCOPES = 'esi-skills.read_skills.v1';
const AUTH_URL = 'https://login.eveonline.com/v2/oauth/authorize/';

for (const key of ['EVE_CLIENT_ID', 'EVE_CLIENT_SECRET', 'CALLBACK_URL', 'SESSION_SECRET']) {
  if (!process.env[key]) {
    console.error(`Missing required env var ${key}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
}

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.SECURE_COOKIES === 'true',
      maxAge: 1000 * 60 * 60 * 24 * 30,
    },
  })
);

// ─── Auth flow ───────────────────────────────────────────────────────
app.get('/login', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  req.session.oauthState = state;
  const url =
    AUTH_URL +
    '?' +
    new URLSearchParams({
      response_type: 'code',
      redirect_uri: process.env.CALLBACK_URL,
      client_id: process.env.EVE_CLIENT_ID,
      scope: SCOPES,
      state,
    });
  res.redirect(url);
});

app.get('/callback', async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || !state || state !== req.session.oauthState) {
      return res.status(400).send('Invalid state. Try logging in again.');
    }
    delete req.session.oauthState;

    const tokens = await esi.exchangeCode(code);
    const { characterId, name } = esi.decodeToken(tokens.access_token);

    db.upsertCharacter({ characterId, name, tokens });
    req.session.characterId = characterId;
    req.session.characterName = name;

    // Pull skills right away so the character shows up ready.
    try {
      const character = db.getCharacter(characterId);
      const { skills, totalSp } = await esi.fetchSkills(character);
      db.saveSkills(characterId, skills, totalSp);
    } catch (e) {
      console.warn(`Could not fetch skills for ${name}: ${e.message}`);
    }

    res.redirect('/');
  } catch (err) {
    console.error(err);
    res.status(500).send('Login failed: ' + err.message);
  }
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

// Everything under /api requires a logged-in capsuleer.
app.use('/api', (req, res, next) => {
  if (!req.session.characterId) return res.status(401).json({ error: 'not_logged_in' });
  next();
});

// ─── API ─────────────────────────────────────────────────────────────
app.get('/api/me', (req, res) => {
  res.json({ characterId: req.session.characterId, name: req.session.characterName });
});

app.get('/api/characters', (req, res) => {
  res.json(
    db.allCharacters().map((c) => ({
      characterId: c.character_id,
      name: c.name,
      totalSp: c.total_sp,
      skillsUpdated: c.skills_updated,
      hasSkills: !!c.skills_json,
    }))
  );
});

app.delete('/api/characters/:id', (req, res) => {
  db.deleteCharacter(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/skills/refresh-all', async (req, res) => {
  const results = [];
  for (const c of db.allCharacters()) {
    try {
      const { skills, totalSp } = await esi.fetchSkills(c);
      db.saveSkills(c.character_id, skills, totalSp);
      results.push({ name: c.name, ok: true });
    } catch (e) {
      results.push({ name: c.name, ok: false, error: e.message });
    }
  }
  res.json({ results });
});

app.get('/api/fits', (req, res) => {
  res.json(
    db.allFits().map((f) => ({
      id: f.id,
      name: f.name,
      ship: f.ship,
      reqCount: Object.keys(JSON.parse(f.requirements_json)).length,
    }))
  );
});

app.post('/api/fits', async (req, res) => {
  try {
    const { eft, name } = req.body || {};
    if (!eft || !eft.trim()) return res.status(400).json({ error: 'Paste a fit in EFT format.' });

    const parsed = fits.parseEft(eft);
    const { requirements, unresolved } = await fits.computeRequirements(parsed);

    const id = db.insertFit({
      name: (name && name.trim()) || parsed.name,
      ship: parsed.ship,
      eft,
      requirements,
      createdBy: req.session.characterId,
    });
    res.json({ id, ship: parsed.ship, unresolved });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/fits/:id', (req, res) => {
  db.deleteFit(Number(req.params.id));
  res.json({ ok: true });
});

// Per-character readiness for one fit, with the exact skills each pilot lacks.
app.get('/api/fits/:id/check', async (req, res) => {
  try {
    const fit = db.getFit(Number(req.params.id));
    if (!fit) return res.status(404).json({ error: 'No such fit.' });
    const requirements = JSON.parse(fit.requirements_json);

    const out = [];
    for (const c of db.allCharacters()) {
      const charSkills = c.skills_json ? JSON.parse(c.skills_json) : {};
      const { canFly, missing } = await fits.checkFit(charSkills, requirements);
      out.push({
        characterId: c.character_id,
        name: c.name,
        hasSkills: !!c.skills_json,
        canFly,
        missing,
      });
    }
    out.sort((a, b) => Number(b.canFly) - Number(a.canFly) || a.name.localeCompare(b.name));
    res.json({ fit: { id: fit.id, name: fit.name, ship: fit.ship, eft: fit.eft }, pilots: out });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Compact fits × pilots readiness grid for the dashboard.
app.get('/api/matrix', async (req, res) => {
  try {
    const characters = db.allCharacters();
    const allFits = db.allFits();
    const grid = [];

    for (const f of allFits) {
      const requirements = JSON.parse(f.requirements_json);
      const cells = [];
      for (const c of characters) {
        const charSkills = c.skills_json ? JSON.parse(c.skills_json) : {};
        const { canFly, missing } = await fits.checkFit(charSkills, requirements);
        cells.push({ characterId: c.character_id, canFly, missingCount: missing.length });
      }
      grid.push({ fitId: f.id, name: f.name, ship: f.ship, cells });
    }

    res.json({
      characters: characters.map((c) => ({
        characterId: c.character_id,
        name: c.name,
        hasSkills: !!c.skills_json,
      })),
      fits: grid,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log(`EVE corp skills running on http://localhost:${PORT}`);
});
