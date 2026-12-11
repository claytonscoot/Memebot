const h=await (await fetch('https://memebot-live-bots.onrender.com/state/audit-data/history.json')).json();
const P=(h.positions||[]);
for(const x of P){if(!x)continue;const c=x.ctx||{};console.log('P '+JSON.stringify({coin:x.coin,o:x.openedAt,cap:x.capIn,pnl:x.pnl,mfe:x.mfePct,mae:x.maePct,held:x.held,ct:c.conf,co:c.confOld,cs:c.confSize,h1:c.ch1h,d:c.ch24h,liq:c.liq,fh:c.fromHigh24,mk:c.mktUp,b:c.bounce,u:c.updh,m:c.mom,dp:c.dip,hy:c.hyb,adj:c.adj,why:(c.confWhy||'').slice(0,200),r:x.rules||c.rules}));}
