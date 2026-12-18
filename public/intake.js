/* IntractMD — shared patient intake block for the pilot-gated surfaces
   (/proactive, /clinical, /deprescribing). PR 1, spec rev 92, "Renal function
   and dose cutoffs".

   WHAT THIS FILE DOES: renders the intake fields, converts units to canonical
   kilograms and inches, and displays the `renal` block the server returns.

   WHAT IT MUST NEVER DO: calculate clearance, hold a cutoff, or decide a severity.
   All of that is in renal.js on the server. This file is served ungated from
   public/ and anyone can download it, which is fine only because it holds none
   of that. Access control does not depend on it.

   Usage:
     IntractMD.intake.mount(containerEl)       -> draws the block
     IntractMD.intake.read()                   -> { age, sex, weightKg, heightIn, scr, box70, box80 }
     IntractMD.intake.renderResult(el, renal)  -> shows the server's renal block
*/
(function () {
  'use strict';
  var NS = (window.IntractMD = window.IntractMD || {});
  var LB_TO_KG = 0.45359237;
  var CM_PER_IN = 2.54;

  var CSS = ''
    + '.ix-block{border:1.5px solid #d8dee8;border-radius:10px;padding:14px 16px;margin:12px 0;background:#fafbfd;font-family:inherit}'
    + '.ix-title{font-size:14px;font-weight:700;margin-bottom:4px}'
    + '.ix-sub{font-size:12px;color:#5b6475;margin-bottom:12px;line-height:1.45}'
    + '.ix-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px 14px}'
    + '.ix-f label{display:block;font-size:12px;font-weight:600;margin-bottom:4px}'
    + '.ix-f input[type=number],.ix-f select{width:100%;box-sizing:border-box;padding:7px 8px;border:1.5px solid #cfd6e2;border-radius:6px;font-size:14px;font-family:inherit;background:#fff}'
    + '.ix-pair{display:flex;gap:6px}.ix-pair input{min-width:0}.ix-pair select{width:auto;flex:0 0 auto}'
    + '.ix-checks{display:flex;flex-wrap:wrap;gap:8px 18px;margin-top:12px;font-size:13px}'
    + '.ix-checks label{display:flex;align-items:center;gap:6px;cursor:pointer}'
    + '.ix-hint{font-size:11px;color:#6b7385;margin-top:6px;line-height:1.4}'
    + '.ix-err{font-size:12px;color:#a3271f;margin-top:8px}'
    + '.ix-res{border:1.5px solid #d8dee8;border-radius:10px;padding:14px 16px;margin:12px 0;background:#fff}'
    + '.ix-res h4{margin:0 0 6px;font-size:14px}'
    + '.ix-val{font-size:13px;margin-bottom:6px}'
    + '.ix-card{border-left:4px solid #8a94a6;padding:8px 10px;margin-top:8px;background:#f7f8fa;border-radius:0 6px 6px 0;font-size:13px;line-height:1.45}'
    + '.ix-card b{display:block;margin-bottom:3px}'
    + '.ix-sev-Critical{border-left-color:#8B0000}.ix-sev-High{border-left-color:#C05020}'
    + '.ix-sev-Moderate{border-left-color:#D4860A}.ix-sev-Actionable{border-left-color:#1f5fa8}.ix-sev-Borderline{border-left-color:#b08a00}';

  function injectCss() {
    if (document.getElementById('ix-css')) return;
    var s = document.createElement('style');
    s.id = 'ix-css';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var HTML = ''
    + '<div class="ix-block" id="ix-block">'
    + '<div class="ix-title">Kidney function (optional)</div>'
    + '<div class="ix-sub">Used to estimate creatinine clearance for kidney-cleared medications. '
    + 'Every field is optional; the report says what could not be assessed and why.</div>'
    + '<div class="ix-grid">'
    + '<div class="ix-f"><label for="ix-age">Exact age (years)</label><input type="number" id="ix-age" min="18" max="120" step="1" inputmode="numeric"></div>'
    + '<div class="ix-f"><label for="ix-sex">Sex</label><select id="ix-sex"><option value="">Not given</option><option value="female">Female</option><option value="male">Male</option></select></div>'
    + '<div class="ix-f"><label for="ix-weight">Weight</label><div class="ix-pair">'
    + '<input type="number" id="ix-weight" min="0" step="0.1" inputmode="decimal">'
    + '<select id="ix-weight-unit" aria-label="Weight unit"><option value="lb">lb</option><option value="kg">kg</option></select></div></div>'
    + '<div class="ix-f"><label for="ix-height-ft">Height</label>'
    + '<div class="ix-pair" id="ix-height-ftin"><input type="number" id="ix-height-ft" min="0" step="1" placeholder="ft" aria-label="Feet">'
    + '<input type="number" id="ix-height-in" min="0" max="11.9" step="0.5" placeholder="in" aria-label="Inches">'
    + '<select id="ix-height-unit" aria-label="Height unit"><option value="ftin">ft-in</option><option value="cm">cm</option></select></div>'
    + '<div class="ix-pair" id="ix-height-cmrow" style="display:none"><input type="number" id="ix-height-cm" min="0" step="0.5" placeholder="cm" aria-label="Centimetres">'
    + '<select id="ix-height-unit2" aria-label="Height unit"><option value="ftin">ft-in</option><option value="cm" selected>cm</option></select></div></div>'
    + '<div class="ix-f"><label for="ix-scr">Serum creatinine (mg/dL)</label><input type="number" id="ix-scr" min="0" step="0.01" inputmode="decimal"></div>'
    + '</div>'
    + '<div class="ix-checks">'
    + '<label><input type="checkbox" id="ix-box70"> 70 or over</label>'
    + '<label><input type="checkbox" id="ix-box80"> 80 or over</label>'
    + '</div>'
    + '<div class="ix-hint">If no exact age is entered, a ticked box stands in for it (80, or 70). '
    + 'With neither, clearance is not calculated rather than guessed.</div>'
    + '<div class="ix-err" id="ix-err" style="display:none"></div>'
    + '</div>';

  var mounted = false;

  function $(id) { return document.getElementById(id); }

  function setHeightUnit(u) {
    $('ix-height-ftin').style.display = u === 'cm' ? 'none' : 'flex';
    $('ix-height-cmrow').style.display = u === 'cm' ? 'flex' : 'none';
    $('ix-height-unit').value = u;
    $('ix-height-unit2').value = u;
  }

  function mount(container) {
    if (!container) return;
    injectCss();
    container.innerHTML = HTML;
    mounted = true;
    $('ix-height-unit').addEventListener('change', function () { setHeightUnit(this.value); });
    $('ix-height-unit2').addEventListener('change', function () { setHeightUnit(this.value); });
  }

  // A blank field is absent (null). A non-numeric value is also absent, and listed
  // so the surface can say so; the server re-checks every value regardless.
  function numOrNull(id, problems, label) {
    var el = $(id);
    if (!el) return null;
    var raw = String(el.value).trim();
    if (raw === '') return null;
    var n = Number(raw);
    if (!isFinite(n) || n <= 0) { problems.push(label); return null; }
    return n;
  }

  function read() {
    if (!mounted || !$('ix-block')) return null;
    var problems = [];
    var age = numOrNull('ix-age', problems, 'age');
    var w = numOrNull('ix-weight', problems, 'weight');
    var weightKg = w == null ? null : ($('ix-weight-unit').value === 'kg' ? w : w * LB_TO_KG);
    var heightIn = null;
    if ($('ix-height-unit').value === 'cm') {
      var cm = numOrNull('ix-height-cm', problems, 'height');
      heightIn = cm == null ? null : cm / CM_PER_IN;
    } else {
      var ft = numOrNull('ix-height-ft', problems, 'height');
      var inchRaw = String($('ix-height-in').value).trim();
      var inch = inchRaw === '' ? 0 : Number(inchRaw);
      if (!isFinite(inch) || inch < 0 || inch >= 12) { problems.push('height inches'); inch = null; }
      // Inches alone, with feet blank, is not a height; treat the field as blank.
      heightIn = ft == null || inch == null ? null : ft * 12 + inch;
    }
    var scr = numOrNull('ix-scr', problems, 'serum creatinine');
    var err = $('ix-err');
    if (problems.length) {
      err.textContent = 'Not used because the value could not be read: ' + problems.join(', ') + '.';
      err.style.display = 'block';
    } else {
      err.style.display = 'none';
    }
    return {
      age: age,
      sex: $('ix-sex').value || null,
      weightKg: weightKg,
      heightIn: heightIn,
      scr: scr,
      box70: $('ix-box70').checked,
      box80: $('ix-box80').checked
    };
  }

  // Display only. Every number, severity and sentence here comes from the server.
  function renderResult(container, renal) {
    if (!container) return;
    injectCss();
    // No block at all means the server never answered (e.g. /proactive's offline
    // fallback). Say so rather than letting the section disappear.
    if (!renal) renal = { assessed: false, statement: 'Kidney clearance was not assessed because the analysis did not complete.', findings: [] };
    var h = '<div class="ix-res"><h4>Kidney clearance</h4>';
    if (!renal.assessed) {
      h += '<div class="ix-val">' + esc(renal.statement) + '</div>';
    } else if (renal.exact) {
      h += '<div class="ix-val">Estimated creatinine clearance: <b>' + esc(renal.crcl.toFixed(1)) + ' mL/min</b> (Cockcroft-Gault).</div>';
    } else {
      h += '<div class="ix-val">Estimated creatinine clearance: <b>' + esc(renal.crcl_min.toFixed(1))
        + (renal.crcl_max !== renal.crcl_min ? '\u2013' + esc(renal.crcl_max.toFixed(1)) : '')
        + ' mL/min</b>, because height was not recorded.</div>';
      if (renal.prompt_for_height) {
        h += '<div class="ix-val"><b>Please record an exact height.</b> This range reaches a threshold that changes the assessment.</div>';
      }
    }
    if (renal.rejected_inputs && renal.rejected_inputs.length) {
      h += '<div class="ix-hint">Not used because the value was outside the accepted range: ' + esc(renal.rejected_inputs.join(', ')) + '.</div>';
    }
    (renal.findings || []).forEach(function (f) {
      h += '<div class="ix-card ix-sev-' + esc(f.severity) + '"><b>' + esc(f.headline) + ' \u2014 ' + esc(f.severity) + '</b>' + esc(f.card) + '</div>';
    });
    if (renal.coverage_note) {
      h += '<div class="ix-hint">' + esc(renal.coverage_note) + '</div>';
    }
    h += '</div>';
    container.innerHTML = h;
  }

  NS.intake = { mount: mount, read: read, renderResult: renderResult };
})();
