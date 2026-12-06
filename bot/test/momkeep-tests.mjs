// momkeep-v1: momentum floor keeps 40% of the peak gain once the peak is +15%.
import {momStopNow, momKeepLevel} from '../xs.mjs';
let pass = 0, fail = 0; const t = (n, c) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + n); };
const e = 1, near = (a, b) => Math.abs(a - b) < 1e-9;
t('under +15% peak: no keep level', momKeepLevel({entry: e, peak: 1.14}) === 0);
t('+22% peak: floor at +8.8%', near(momStopNow({entry: e, stop: 0.9, peak: 1.22}), 1.088));
t('+70% peak: 20% trail (+36%) beats keep (+28%)', near(momStopNow({entry: e, stop: 0.9, peak: 1.7}), 1.36));
t('+12% peak: break-even +1.5% only', near(momStopNow({entry: e, stop: 0.9, peak: 1.12}), 1.015));
t('off switch: +22% peak back to break-even', near(momStopNow({entry: e, stop: 0.9, peak: 1.22, keep: false}), 1.015));
console.log(pass + '/' + (pass + fail) + ' passed'); if (fail) process.exit(1);
