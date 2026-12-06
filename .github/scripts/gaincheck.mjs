const G='https://api.geckoterminal.com/api/v2/networks/solana';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
for (const [sym,mint] of [['Blip','2V1VcRwbu9qpdfApnZ8iMwX8dTjZJK8eRy55jR5Upump'],['LAURA','3D4uB96U3ieoC6VcscDDSq1LmikkgsiRqujfNYvhpump']]) {
  try { const p=await (await fetch(`${G}/tokens/${mint}/pools?page=1`)).json(); const pool=p.data?.[0]; const a=pool?.attributes||{};
    console.log(sym,'pool',a.name,'mc',a.market_cap_usd||a.fdv_usd,'liq',a.reserve_in_usd,'created',a.pool_created_at,'ch',JSON.stringify(a.price_change_percentage),'tx1h',JSON.stringify(a.transactions?.h1));
    await sleep(2500);
    const addr=pool.attributes.address; const o=await (await fetch(`${G}/pools/${addr}/ohlcv/minute?aggregate=15&limit=60&currency=usd`)).json();
    const rows=(o.data?.attributes?.ohlcv_list||[]).slice().reverse(); const px=Number(a.base_token_price_usd), mc=Number(a.market_cap_usd||a.fdv_usd), k=mc/px;
    const hi=Math.max(...rows.map(r=>r[2])), lo=Math.min(...rows.map(r=>r[3]));
    console.log(sym,'15m bars',rows.length,'highMC',Math.round(hi*k),'lowMC',Math.round(lo*k),'nowMC',Math.round(mc),'fromHigh%',((px/hi-1)*100).toFixed(1));
    console.log(sym,'closesMC',rows.slice(-24).map(r=>Math.round(r[4]*k/1000)+'K').join(' '));
    await sleep(2500);
  } catch(e){ console.log(sym,'err',e.message); }
}
