const fs = require('node:fs');
const names = ['signin-v2-identifier', 'signin-bare', 'pay-settings', 'myaccount', 'family-invite'];
for (const n of names) {
  const p = 'docs/google-dom/' + n + '.json';
  if (!fs.existsSync(p)) { console.log('MISSING ' + p); continue; }
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  console.log('=========== ' + n + ' ===========');
  console.log('URL: ' + j.url);
  console.log('TITLE: ' + j.title);
  console.log('hasLoginForm: ' + j.hasLoginForm + ' | counts: ' + JSON.stringify(j.counts));
  console.log('antiSignals: ' + JSON.stringify(j.antiSignals));
  console.log('forms: ' + JSON.stringify(j.forms));
  if (j.frames) console.log('frames: ' + JSON.stringify(j.frames));
  console.log('-- inputs --');
  (j.inputs || []).forEach((i) =>
    console.log('  type=' + i.type + ' name=' + JSON.stringify(i.name) + ' id=' + JSON.stringify(i.id) + ' aria=' + JSON.stringify(i['aria-label']) + ' ph=' + JSON.stringify(i.placeholder) + ' ac=' + JSON.stringify(i.autocomplete) + ' jsname=' + JSON.stringify(i.jsname) + ' vis=' + i.visible)
  );
  console.log('-- buttons --');
  (j.buttons || []).forEach((b) =>
    console.log('  <' + b.tag + '> text=' + JSON.stringify(b.text) + ' id=' + JSON.stringify(b.id) + ' jsname=' + JSON.stringify(b.jsname) + ' type=' + JSON.stringify(b.type) + ' aria=' + JSON.stringify(b['aria-label']) + ' vis=' + b.visible)
  );
  console.log('-- links --');
  (j.links || []).forEach((l) => console.log('  ' + l.href + '  [' + l.text + ']'));
  if (j.selResults) {
    console.log('-- SEL probe --');
    for (const g of Object.keys(j.selResults)) {
      console.log(' [' + g + ']');
      j.selResults[g].forEach((r) => {
        const verdict = r.count > 0 && r.visibleCount > 0 ? 'HIT ' : r.count > 0 ? 'HIT-HIDDEN' : 'MISS';
        console.log('   ' + verdict + ' n=' + r.count + ' vis=' + r.visibleCount + '  ' + r.sel + (r.error ? '  ERR=' + r.error : ''));
        (r.sample || []).slice(0, 2).forEach((x) =>
          console.log('        -> <' + x.tag + '> id=' + JSON.stringify(x.id) + ' name=' + JSON.stringify(x.name) + ' type=' + JSON.stringify(x.type) + ' jsname=' + JSON.stringify(x.jsname) + ' aria=' + JSON.stringify(x['aria-label']) + ' text=' + JSON.stringify(x.text))
        );
      });
    }
  }
  if (j.needleResults) {
    console.log('-- NEEDLE probe --');
    for (const g of Object.keys(j.needleResults)) {
      const hits = j.needleResults[g].filter((x) => x.hit).map((x) => x.needle);
      console.log('  [' + g + '] hits=' + JSON.stringify(hits) + ' / ' + j.needleResults[g].length);
    }
  }
  console.log('-- bodyTextSample (first 700) --');
  console.log(String(j.bodyTextSample || '').slice(0, 700).replace(/\n+/g, ' | '));
  console.log();
}
