'use strict';

const esi = require('./esi');

// Parse an EFT-format fit into { ship, name, items[] }.
// EFT looks like:
//   [Rifter, Shield Kite]
//   200mm AutoCannon II, Republic Fleet EMP S
//   1MN Afterburner II
//
//   Warrior II x5
function parseEft(text) {
  const lines = text.split(/\r?\n/);
  let ship = null;
  let name = null;
  const items = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('[')) {
      // First bracketed line is "[Ship, Fit name]". Later bracket lines
      // are empty-slot markers like "[Empty High slot]" — skip those.
      if (!ship) {
        const inner = line.replace(/^\[/, '').replace(/\]$/, '');
        const [shipPart, ...rest] = inner.split(',');
        ship = shipPart.trim();
        name = rest.join(',').trim() || 'Unnamed fit';
      }
      continue;
    }

    // A line may be "Module, Charge" or "Drone xN" or "Cargo Item xN".
    const [modulePart, chargePart] = line.split(',');
    const moduleName = stripQty(modulePart);
    const charge = chargePart ? stripQty(chargePart) : null;

    if (moduleName && !moduleName.startsWith('[')) items.push(moduleName);
    if (charge) items.push(charge);
  }

  if (!ship) throw new Error('Could not find a ship line. Paste a fit in EFT format.');
  return { ship, name, items };
}

function stripQty(s) {
  return (s || '').trim().replace(/\s+x\d+$/i, '').trim();
}

// Build the aggregated skill requirements for a fit:
// every required skill across the hull + all modules/charges, at the
// highest level any item demands. Returns { "<skillId>": level }.
async function computeRequirements({ ship, items }) {
  const names = [ship, ...items];
  const nameToId = await esi.resolveNames(names);

  const required = {}; // skillId -> max level
  const typeIds = [...new Set(Object.values(nameToId))];

  for (const typeId of typeIds) {
    const { requirements } = await esi.typeSkillRequirements(typeId);
    for (const { skillId, level } of requirements) {
      if (!required[skillId] || level > required[skillId]) {
        required[skillId] = level;
      }
    }
  }

  // Warn about names ESI could not resolve (typos, renamed items, abyssal mods).
  const unresolved = names.filter((n) => !(n in nameToId));
  return { requirements: required, unresolved: [...new Set(unresolved)] };
}

// Compare a character's trained skills against a fit's requirements.
// charSkills is { skillId: trainedLevel }. requirements is { skillId: level }.
async function checkFit(charSkills, requirements) {
  const missing = [];
  for (const [skillId, needed] of Object.entries(requirements)) {
    const have = charSkills[skillId] || 0;
    if (have < needed) {
      missing.push({
        skillId: Number(skillId),
        name: await esi.skillName(Number(skillId)),
        required: needed,
        have,
      });
    }
  }
  missing.sort((a, b) => a.name.localeCompare(b.name));
  return { canFly: missing.length === 0, missing };
}

module.exports = { parseEft, computeRequirements, checkFit };
