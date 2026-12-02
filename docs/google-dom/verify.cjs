/**
 * 自检：报告里每条 HIT 都必须能在同名 json 的 inputs/buttons 里找到对应元素
 */
const fs = require('node:fs');
const names = ['signin-v2-identifier', 'signin-bare', 'pay-settings'];
let pass = 0;
let fail = 0;
const lines = [];
for (const n of names) {
  const j = JSON.parse(fs.readFileSync(`docs/google-dom/${n}.json`, 'utf8'));
  const inputs = j.inputs || [];
  const buttons = j.buttons || [];
  for (const g of Object.keys(j.selResults)) {
    for (const r of j.selResults[g]) {
      const isHit = r.count > 0 && r.visibleCount > 0;
      if (!isHit) continue;
      const s = (r.sample || [])[0] || {};
      let found = null;
      if (s.tag === 'input') {
        found = inputs.find((i) => i.id === s.id && i.name === s.name && i.type === s.type) || null;
        if (found && !found.visible) found = null;
      } else {
        found = buttons.find((b) => (s.id ? b.id === s.id : b.text === s.text)) || null;
        if (found && !found.visible) found = null;
      }
      if (found) {
        pass++;
        lines.push(`PASS  ${n.padEnd(20)} ${g.padEnd(13)} ${r.sel}  ->  <${s.tag}> id=${JSON.stringify(s.id)} name=${JSON.stringify(s.name)} type=${JSON.stringify(s.type)} jsname=${JSON.stringify(s.jsname)}`);
      } else {
        fail++;
        lines.push(`FAIL  ${n.padEnd(20)} ${g.padEnd(13)} ${r.sel}  ->  sample=${JSON.stringify(s)}`);
      }
    }
  }
}
lines.push('');
lines.push(`HIT 复核: PASS=${pass} FAIL=${fail}`);
fs.writeFileSync('docs/google-dom/_verify.txt', lines.join('\n'), 'utf8');
console.log(lines.join('\n'));
