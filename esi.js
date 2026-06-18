'use strict';

const db = require('./db');

const ESI = 'https://esi.evetech.net/latest';
const TOKEN_URL = 'https://login.eveonline.com/v2/oauth/token';
const UA = process.env.ESI_USER_AGENT || 'eve-corp-skills';

// Dogma attribute IDs that encode an item's required skills.
// Each pair is [requiredSkillTypeAttr, requiredSkillLevelAttr].
const SKILL_REQ_ATTRS = [
  [182, 277],
  [183, 278],
  [184, 279],
  [1285, 1286],
  [1289, 1287],
  [1290, 1288],
];

function authHeader() {
  const id = process.env.EVE_CLIENT_ID;
  const secret = process.env.EVE_CLIENT_SECRET;
  return 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64');
}

// Exchange an authorization code (from the SSO callback) for tokens.
async function exchangeCode(code) {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code });
  return tokenRequest(body);
}

// Use a refresh token to get a fresh access token.
async function refresh(refreshToken) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  return tokenRequest(body);
}

async function tokenRequest(body) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: authHeader(),
      Host: 'login.eveonline.com',
      'User-Agent': UA,
    },
    body,
  });
  if (!res.ok) {
    throw new Error(`SSO token request failed: ${res.status} ${await res.text()}`);
  }
  return res.json(); // { access_token, expires_in, refresh_token, token_type }
}

// Decode the character id + name out of the access-token JWT.
// We received it directly from CCP over TLS, so we trust it without
// re-verifying the signature. (To harden, verify against the JWKS at
// https://login.eveonline.com/.well-known/oauth-authorization-server)
function decodeToken(accessToken) {
  const payload = JSON.parse(
    Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8')
  );
  return {
    characterId: Number(String(payload.sub).split(':').pop()),
    name: payload.name,
  };
}

// Return a valid access token for a stored character, refreshing if needed.
async function validAccessToken(character) {
  const skewMs = 30 * 1000; // refresh a little early
  if (Date.now() < character.token_expiry - skewMs) {
    return character.access_token;
  }
  const tokens = await refresh(character.refresh_token);
  db.updateTokens(character.character_id, tokens);
  return tokens.access_token;
}

async function esiGet(path, accessToken) {
  const headers = { Accept: 'application/json', 'User-Agent': UA };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  const res = await fetch(`${ESI}${path}`, { headers });
  if (!res.ok) throw new Error(`ESI GET ${path} -> ${res.status} ${await res.text()}`);
  return res.json();
}

async function esiPost(path, payload) {
  const res = await fetch(`${ESI}${path}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': UA,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`ESI POST ${path} -> ${res.status} ${await res.text()}`);
  return res.json();
}

// Fetch a character's trained skills as { skillId: trainedLevel }.
async function fetchSkills(character) {
  const token = await validAccessToken(character);
  const data = await esiGet(`/characters/${character.character_id}/skills/`, token);
  const map = {};
  for (const s of data.skills || []) map[s.skill_id] = s.trained_skill_level;
  return { skills: map, totalSp: data.total_sp };
}

// Resolve an array of item names to { name: typeId } for inventory types.
async function resolveNames(names) {
  const out = {};
  const unique = [...new Set(names.filter(Boolean))];
  // /universe/ids/ accepts up to 500 names per call.
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const data = await esiPost('/universe/ids/', chunk);
    for (const t of data.inventory_types || []) out[t.name] = t.id;
  }
  return out;
}

// Get an item type's required skills as [{ skillId, level }], with caching.
async function typeSkillRequirements(typeId) {
  const cached = db.getType(typeId);
  if (cached) {
    return { name: cached.name, requirements: JSON.parse(cached.requirements_json) };
  }
  const data = await esiGet(`/universe/types/${typeId}/`);
  const attrs = {};
  for (const a of data.dogma_attributes || []) attrs[a.attribute_id] = a.value;

  const requirements = [];
  for (const [skillAttr, levelAttr] of SKILL_REQ_ATTRS) {
    if (attrs[skillAttr]) {
      requirements.push({
        skillId: Number(attrs[skillAttr]),
        level: Number(attrs[levelAttr] || 1),
      });
    }
  }
  db.putType(typeId, data.name, requirements);
  return { name: data.name, requirements };
}

// Get a skill type's display name (cached via the type cache).
async function skillName(skillId) {
  const cached = db.getType(skillId);
  if (cached) return cached.name;
  const { name } = await typeSkillRequirements(skillId); // populates cache
  return name;
}

module.exports = {
  exchangeCode,
  decodeToken,
  fetchSkills,
  resolveNames,
  typeSkillRequirements,
  skillName,
  validAccessToken,
};
