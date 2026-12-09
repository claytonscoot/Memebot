// Read-only: download daily history (Yahoo chart API, adjusted + raw) for the probot backtests.
const syms=["SPY","QQQ","IWM","MDY","VTV","XLB","XLC","XLE","XLF","XLI","XLK","XLP","XLRE","XLU","XLV","XLY","VEA","VWO","EWJ","INDA","SHY","IEF","TLT","LQD","GLD","SGOV","BTC-USD","ETH-USD"];
const out={};
for(const s of syms){
  for(let a=0;a<3;a++){
    try{
      const r=await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${s}?period1=946684800&period2=${Math.floor(Date.now()/1000)}&interval=1d&events=div%2Csplit&includeAdjustedClose=true`,{headers:{"User-Agent":"Mozilla/5.0"}});
      const j=await r.json(); const x=j.chart.result[0]; const q=x.indicators.quote[0];
      out[s]={t:x.timestamp,o:q.open,h:q.high,l:q.low,c:q.close,ac:x.indicators.adjclose?.[0]?.adjclose};
      console.log(s,x.timestamp.length,new Date(x.timestamp[0]*1000).toISOString().slice(0,10));break;
    }catch(e){console.log(s,"err",e.message);await new Promise(r=>setTimeout(r,3000))}
  }
}
// Kraken cross-check (720 daily bars)
for(const p of ["XBTUSD","ETHUSD"]){try{const r=await fetch(`https://api.kraken.com/0/public/OHLC?pair=${p}&interval=1440`);const j=await r.json();out["KR_"+p]=Object.values(j.result)[0];console.log(p,out["KR_"+p].length)}catch(e){console.log(p,e.message)}}
// Kraken pair minimums
try{const r=await fetch("https://api.kraken.com/0/public/AssetPairs?pair=XBTUSD,ETHUSD");const j=await r.json();out.KR_PAIRS=Object.fromEntries(Object.entries(j.result).map(([k,v])=>[k,{ordermin:v.ordermin,costmin:v.costmin}]));console.log(JSON.stringify(out.KR_PAIRS))}catch(e){console.log(e.message)}
const fs=await import("fs");const zlib=await import("zlib");
fs.writeFileSync("daily.json.gz",zlib.gzipSync(JSON.stringify(out)));
