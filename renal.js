// Creatinine clearance and per-drug renal cutoffs for the three pilot-gated surfaces.
// Spec: IntractMD Geriatric Risk Rules Specification rev 92, "Renal function and dose
// cutoffs". Thresholds and constants live in data/renal.json, not here.
//
// SERVER-SIDE ONLY. public/intake.js collects the inputs and displays what this module
// returns; it holds no thresholds and does no calculation. Keep it that way.
//
// PROVENANCE. The calculation functions (devineIBW, selectWeight, cockcroftGault,
// crclAtHeight, candidateHeights, guardBand, resolveAge, evaluateRenal) are ported
// from intractmd-geriatric-engine renal.js at 8a61971, where they reproduce 58 of the
// reviewer's 60 published dossier values (the two that differ are his, see spec rev 92).
// Changes from the engine are marked "PR 1:" below.
'use strict';

const fs = require('fs');
const path = require('path');

const R = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'renal.json'), 'utf8'));

// ── name matching (from engine resolve.js) ──────────────────────────────────────
// Longest table name contained in the input. Deliberately dumb: brand names and
// combination spellings ("Bactrim", "sulfamethoxazole/trimethoprim") do not match.
const norm = s => String(s).toLowerCase().replace(/[‐-―]/g, '-').replace(/\s+/g, ' ').trim();
function matchName(input, names) {
  const n = norm(input);
  let best = null;
  for (const cand of names) {
    const c = norm(cand);
    if (n === c || n.startsWith(c + ' ') || n.includes(' ' + c + ' ') || n.startsWith(c + '-')) {
      if (!best || c.length > norm(best).length) best = cand;
    }
  }
  return best;
}

// ── Devine ideal body weight ────────────────────────────────────────────────────
// Deliberately NOT clamped at 60 inches (dossier v3 §2; spec rev 92: his 4'10" female
// at IBW 40.9 kg only reproduces on the unclamped line). Do not add a clamp.
function devineIBW(sex, inches) {
  const base = R.devine.base_kg[sex];
  if (base === undefined) throw new Error('devineIBW: unknown sex "' + sex + '"');
  return base + R.devine.per_inch_over_60 * (inches - 60);
}

// ── the three-tier weight selection (resolved 30 November) ─────────────────────
function selectWeight(abwKg, ibwKg) {
  const ratio = abwKg / ibwKg;
  if (abwKg < ibwKg) return { kg: abwKg, tier: 'actual', ratio };
  if (ratio <= 1.20) return { kg: ibwKg, tier: 'ideal', ratio };
  return { kg: ibwKg + R.weight_selection.adjusted_factor * (abwKg - ibwKg), tier: 'adjusted', ratio };
}

// ── Cockcroft-Gault ─────────────────────────────────────────────────────────────
function cockcroftGault({ age, sex, scr, weightKg }) {
  const v = ((140 - age) * weightKg) / (72 * scr);
  return sex === 'female' ? v * 0.85 : v;
}

function crclAtHeight({ age, sex, scr, abwKg }, inches) {
  const ibw = devineIBW(sex, inches);
  const w = selectWeight(abwKg, ibw);
  return { inches, ibw, weight_used: w, crcl: cockcroftGault({ age, sex, scr, weightKg: w.kg }) };
}

// ── the four-point candidate set (blank-height fallback only) ──────────────────
// H_min, H_max, and the interior breakpoints when inside the range:
//   H_eq   : ABW = IBW          -> 60 + (ABW - IBW_60) / 2.3
//   H_1.20 : ABW = 1.20 x IBW   -> 60 + ((ABW / 1.20) - IBW_60) / 2.3
// The MINIMUM over these is exact and the tier reads from it. The MAXIMUM can be
// understated by up to 8% (the supremum sits just below H_1.20, never evaluated).
// That is deliberate and safe - it suppresses prompts only where the assigned tier is
// already more conservative than the truth. Do not "fix" it.
function candidateHeights(sex, abwKg, [lo, hi]) {
  const base = R.devine.base_kg[sex];
  const slope = R.devine.per_inch_over_60;
  const hEq = 60 + (abwKg - base) / slope;
  const h120 = 60 + ((abwKg / 1.20) - base) / slope;
  const inside = h => h > lo && h < hi;
  const out = [{ inches: lo, why: 'H_min' }, { inches: hi, why: 'H_max' }];
  if (inside(h120)) out.push({ inches: h120, why: 'H_1.20' });
  if (inside(hEq)) out.push({ inches: hEq, why: 'H_eq' });
  return { points: out.sort((a, b) => a.inches - b.inches), hEq, h120 };
}

// ── the guard band (resolved 8 December) ────────────────────────────────────────
function guardBand(min, max) {
  const straddled = R.hard_cutoffs.filter(c => min < c && max >= c);
  const bands = R.borderline_bands.filter(([a, b]) => min < b && max > a);
  return {
    prompt: straddled.length > 0 || bands.length > 0,
    straddles_cutoff: straddled,
    intersects_borderline: bands.map(([a, b]) => a + '-' + b),
  };
}

// ── age, by one of four routes, in this order (resolved 3 December) ────────────
function resolveAge(p) {
  if (p.age !== undefined && p.age !== null) return { age: p.age, route: 1, by: 'exact age given' };
  if (p.box80) return { age: 80, route: 2, by: '80+ box ticked, no exact age' };
  if (p.box70) return { age: 70, route: 3, by: '70+ box ticked, no exact age - the conservative estimate' };
  return { age: null, route: 4, by: 'no exact age and neither box ticked - do not guess' };
}

const has = v => v !== undefined && v !== null;

function notAssessed(out, reason, statement, profile, age) {
  out.assessed = false;
  out.reason = reason;
  out.statement = statement;
  out.apixaban = apixabanCheck(profile, age);
  return out;
}

// ── the whole evaluation ────────────────────────────────────────────────────────
// Height known -> ONE evaluation at the true height. Height blank -> the four-point
// sweep over the sex-specific range, with the guard band. Never both.
function evaluateRenal(profile) {
  const { sex, scr, abwKg, heightIn } = profile;
  const out = { inputs: { sex: sex || null, scr: has(scr) ? scr : null, abwKg: has(abwKg) ? abwKg : null,
    heightIn: has(heightIn) ? heightIn : null } };

  if (!has(scr)) return notAssessed(out, 'no serum creatinine',
    'Kidney clearance was not assessed because no serum creatinine value was provided.', profile, null);

  const a = resolveAge(profile);
  out.age = a;
  // The apixaban exception: it still runs with no age (two of three criteria are age-free).
  if (a.age === null) return notAssessed(out, 'no age',
    'Kidney clearance was not calculated because age was not provided.', profile, null);
  if (!has(abwKg)) return notAssessed(out, 'no weight',
    'Kidney clearance was not assessed because no weight was provided.', profile, a.age);
  // PR 1: the engine never received a profile without sex. Sex is required for the
  // 0.85 factor and for ideal body weight, so a missing sex stops the calculation.
  if (sex !== 'male' && sex !== 'female') return notAssessed(out, 'no sex',
    'Kidney clearance was not calculated because sex was not provided.', profile, a.age);

  const base = { age: a.age, sex, scr, abwKg };
  if (has(heightIn)) {
    const e = crclAtHeight(base, heightIn);
    out.assessed = true;
    out.exact = true;
    out.crcl = e.crcl;
    out.crcl_min = e.crcl;
    out.crcl_max = e.crcl;
    out.detail = e;
    out.prompt_for_height = false;
  } else {
    const range = R.sweep_inches[sex];
    const ibwShortest = devineIBW(sex, range[0]);
    const nothingToSweep = abwKg < ibwShortest;
    const { points, hEq, h120 } = candidateHeights(sex, abwKg, range);
    const evals = points.map(pt => Object.assign(crclAtHeight(base, pt.inches), { why: pt.why }));
    const vals = evals.map(e => e.crcl);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    out.assessed = true;
    out.exact = false;
    out.swept = {
      range_inches: range, nothing_to_sweep: nothingToSweep, h_eq: hEq, h_120: h120,
      evaluated: evals.map(e => ({ inches: e.inches, ibw: e.ibw, tier: e.weight_used.tier, crcl: e.crcl, why: e.why })),
      flat: Math.abs(max - min) < 1e-9,
    };
    out.crcl_min = min;
    out.crcl_max = max;
    out.crcl = min;                 // the tier reads from the minimum, which is exact
    out.tier_read_from = 'minimum';
    const g = guardBand(min, max);
    out.prompt_for_height = g.prompt;
    out.guard_band = g;
  }
  out.borderline = R.borderline_bands
    .filter(([lo, hi]) => out.crcl >= lo && out.crcl < hi).map(([lo, hi]) => lo + '-' + hi);
  out.apixaban = apixabanCheck(profile, a.age);
  return out;
}

// ── apixaban: two of three, and it runs with no age ─────────────────────────────
function apixabanCheck(p, age) {
  const c = R.apixaban.criteria;
  const met = [];
  if (has(p.scr) && p.scr >= c.scr_at_or_above) met.push('SCr >= ' + c.scr_at_or_above);
  if (has(age) && age >= c.age_at_or_above) met.push('age >= ' + c.age_at_or_above);
  if (has(p.abwKg) && p.abwKg <= c.weight_kg_at_or_below) met.push('weight <= ' + c.weight_kg_at_or_below + ' kg');
  const reduce = met.length >= R.apixaban.criteria_needed;
  return { criteria_met: met, reduce, action: reduce ? R.apixaban.action : null, evaluated_without_age: !has(age) };
}

// ── intake sanitising ───────────────────────────────────────────────────────────
// The server is authoritative. Anything missing, non-numeric or implausible is treated
// as absent and listed in rejected_inputs, so the report says why rather than guessing.
const LIMITS = { age: [18, 120], weightKg: [20, 350], heightIn: [36, 96], scr: [0.1, 20] };
function sanitizeIntake(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const rejected = [];
  const num = (key) => {
    const v = r[key];
    if (v === undefined || v === null || v === '') return undefined;
    const n = typeof v === 'number' ? v : Number(v);
    const [lo, hi] = LIMITS[key];
    if (!Number.isFinite(n) || n < lo || n > hi) { rejected.push(key); return undefined; }
    return n;
  };
  const sex = r.sex === 'male' || r.sex === 'female' ? r.sex : undefined;
  if (r.sex !== undefined && r.sex !== null && r.sex !== '' && !sex) rejected.push('sex');
  return {
    profile: {
      age: num('age'), sex, abwKg: num('weightKg'), heightIn: num('heightIn'), scr: num('scr'),
      box70: r.box70 === true, box80: r.box80 === true,
    },
    rejected,
  };
}

// ── per-drug findings ───────────────────────────────────────────────────────────
// One decimal, half up. Plain Math.round(v*10)/10 is wrong here: the acceptance case
// with height blank is exactly 50.25, stored as 50.2499999..., and would show 50.2 -
// the truncation spec rev 92 corrected. Clear float noise at 3 dp, then round half up.
const r1 = v => Math.floor((Math.round(v * 1000) + 50) / 100) / 10;

function renalFindings(drugs, profile, surface) {
  const clinician = surface === 'clinician';
  const ev = evaluateRenal(profile);
  const out = [];
  const present = names => (drugs || []).filter(d => matchName(String(d), [].concat(names)));
  const closing = clinician
    ? ' This is for the prescriber or pharmacist to review.'
    : ' Talk to your prescriber or pharmacist before changing how you take any medication.';

  for (const d of present('apixaban')) {
    if (ev.apixaban.reduce) {
      out.push({
        id: 'renal_apixaban_dose_reduction', severity: 'Actionable', drugs: [d],
        headline: 'Apixaban dose-reduction criteria met',
        card: 'Apixaban dose reduction is indicated when two of three criteria are present. Present here: '
          + ev.apixaban.criteria_met.join('; ') + '.' + (clinician ? ' ' + R.apixaban.action + '.' : '') + closing,
      });
    }
  }
  if (!ev.assessed) return { findings: out, evaluation: ev };

  const crcl = ev.crcl;
  const val = ev.exact
    ? 'Estimated creatinine clearance is ' + r1(ev.crcl).toFixed(1) + ' mL/min.'
    : 'Estimated creatinine clearance is between ' + r1(ev.crcl_min).toFixed(1) + ' and '
      + r1(ev.crcl_max).toFixed(1) + ' mL/min, because height was not recorded.';
  const heightAsk = ev.prompt_for_height
    ? ' Recording an exact height would narrow this estimate, because the range reaches a threshold that changes the assessment.'
    : '';
  const bandText = clinician
    ? ' ' + R.borderline_wording_clinician
    : ' This sits in a borderline range rather than clearly above or below the threshold. Minor dehydration or weight loss can move it.';

  for (const [name, c] of Object.entries(R.cutoffs)) {
    const hits = [...new Set(present(name))];
    if (!hits.length) continue;
    let sev = null, why = null;
    if (has(c.avoid_below) && crcl < c.avoid_below) { sev = 'Critical'; why = c.avoid_below; }
    else if (has(c.high_risk_below) && crcl < c.high_risk_below) { sev = 'High'; why = c.high_risk_below; }
    else if (crcl < c.below) { sev = has(c.high_risk_below) ? 'Moderate' : 'Actionable'; why = c.below; }

    // Borderline band: a 10 mL/min buffer above each hard cutoff (30, 50, 60), using
    // the two bands the spec names (30-40, 50-60). A clearance in the band above a
    // threshold THIS drug carries is flagged "rather than passing silently".
    // PR 1: the engine applied the band only to findings that already fired; here a
    // drug sitting just above its own cutoff also gets the borderline warning.
    const drugThresholds = [c.below, c.high_risk_below, c.avoid_below].filter(has);
    const inBandAboveOwnCutoff = R.borderline_bands.some(([lo, hi]) =>
      drugThresholds.includes(lo) && crcl >= lo && crcl < hi);

    if (!sev && !inBandAboveOwnCutoff) continue;
    out.push({
      id: 'renal_cutoff_' + name.replace(/[^a-z]+/gi, '_').toLowerCase(),
      severity: sev || 'Borderline', drugs: hits, threshold: why,
      borderline: inBandAboveOwnCutoff,
      headline: sev
        ? (inBandAboveOwnCutoff ? 'Borderline kidney clearance' : 'Reduced kidney clearance') + ' affects ' + hits.join(', ')
        : 'Borderline Renal Clearance \u2014 Monitor/Adjust: ' + hits.join(', '),
      card: val + ' The published threshold for ' + name + ' is ' + c.below + ' mL/min.'
        + (inBandAboveOwnCutoff ? bandText : '') + (clinician && sev ? ' ' + c.action + '.' : '')
        + heightAsk + closing,
    });
  }
  return { findings: out, evaluation: ev };
}

// ── what the endpoints attach to their response ────────────────────────────────
// Always present, so a request with no intake still says clearance was not assessed.
function assessRenal(drugs, rawIntake, surface) {
  const { profile, rejected } = sanitizeIntake(rawIntake);
  const { findings, evaluation: ev } = renalFindings(drugs, profile, surface);
  const block = {
    spec_rev: 92,
    assessed: ev.assessed,
    statement: ev.assessed ? null : ev.statement,
    rejected_inputs: rejected,
    findings,
    // Stated on every report, so a short finding list cannot read as a clean result.
    coverage_note: 'This kidney check recognises ' + (Object.keys(R.cutoffs).length + 1)
      + ' medications by generic name. Oral NSAIDs and brand names are not yet checked.',
  };
  if (ev.assessed) {
    block.crcl = r1(ev.crcl);
    block.crcl_min = r1(ev.crcl_min);
    block.crcl_max = r1(ev.crcl_max);
    block.exact = ev.exact;
    block.age_route = ev.age.route;
    block.age_used = ev.age.age;
    block.weight_tier = ev.exact ? ev.detail.weight_used.tier : null;
    block.prompt_for_height = ev.prompt_for_height;
    block.borderline = ev.borderline;
  }
  return block;
}

module.exports = {
  devineIBW, selectWeight, cockcroftGault, crclAtHeight, candidateHeights, guardBand,
  resolveAge, evaluateRenal, apixabanCheck, sanitizeIntake, renalFindings, assessRenal, R,
};
