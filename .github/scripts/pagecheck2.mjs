import {chromium, devices} from 'playwright';
const b = await chromium.launch({channel: 'chrome'});
const ctx = await b.newContext({...devices['iPhone 13']});
const pg = await ctx.newPage(); const errs = []; const reqs = [];
pg.on('pageerror', e => errs.push('pageerror ' + e.message + ' @ ' + (e.stack || '').split('\n').slice(0, 3).join(' | ')));
pg.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errs.push('console ' + m.type() + ' ' + m.text()); });
pg.on('requestfailed', r => reqs.push('FAILED ' + r.url() + ' ' + (r.failure()?.errorText || '')));
pg.on('response', r => { if (r.status() >= 400) reqs.push(r.status() + ' ' + r.url()); });
await pg.goto('https://memebot-practice.onrender.com/dashboard.html?t=' + Date.now(), {waitUntil: 'networkidle', timeout: 60000});
await pg.waitForTimeout(20000);
const txt = await pg.evaluate(() => document.body.innerText); await pg.screenshot({path: "shot.png"}); console.log("EQ", await pg.evaluate(() => { const e = document.getElementById("eqChart"); return e ? (e.hidden ? "hidden" : e.innerText + " | svgW " + e.querySelector("svg")?.getBoundingClientRect().width) : "none"; }));
console.log('TEXT', txt.slice(0, 2500));
console.log('ERRS', JSON.stringify(errs.slice(0, 15), null, 1));
console.log('REQS', JSON.stringify(reqs.slice(0, 15), null, 1));
const st = await fetch('https://memebot-live-bots.onrender.com/state/audit-data/history.json', {headers: {'accept-encoding': 'gzip'}}).catch(e => ({status: 'err ' + e.message}));
console.log('STATE', st.status, st.headers?.get?.('content-encoding'), st.headers?.get?.('access-control-allow-origin'));
await b.close();
for (const f of ['breaker.json', 'equity.json', 'equity-long.json', 'wallet.json']) { try { const r = await fetch('https://memebot-live-bots.onrender.com/state/audit-data/' + f); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} console.log('F', f, r.status, t.length, Array.isArray(j) ? 'n=' + j.length + ' first=' + JSON.stringify(j[0]) + ' last=' + JSON.stringify(j[j.length - 1]) : j ? 'at=' + new Date(j.at).toISOString() + ' total=' + (j.total ?? j.current) : t.slice(0, 80)); } catch (e) { console.log('F', f, e.message); } }
