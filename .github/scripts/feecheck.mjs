const S='https://memebot-live-bots.onrender.com/state/';
const RPC='https://api.mainnet-beta.solana.com';
const W='8uWm';
async function tx(sig){ if(!sig) return null; try{ const r=await (await fetch(RPC,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getTransaction',params:[sig,{encoding:'jsonParsed',maxSupportedTransactionVersion:0}]})})).json();
  const t=r.result; if(!t) return {err:JSON.stringify(r).slice(0,200)}; const keys=t.transaction.message.accountKeys.map(k=>k.pubkey||k); const wi=keys.findIndex(k=>k.startsWith(W));
  const solD=(t.meta.postBalances[wi]-t.meta.preBalances[wi])/1e9; const mineTok=b=>(b||[]).filter(x=>x.owner&&x.owner.startsWith(W)&&x.mint!=='So11111111111111111111111111111111111111112');
  let rent=0; for(const b of mineTok(t.meta.postTokenBalances)) if(!mineTok(t.meta.preTokenBalances).some(x=>x.accountIndex===b.accountIndex)&&(t.meta.preBalances[b.accountIndex]||0)===0) rent+=t.meta.postBalances[b.accountIndex]||0;
  for(const b of mineTok(t.meta.preTokenBalances)) if((t.meta.postBalances[b.accountIndex]||0)===0&&(t.meta.preBalances[b.accountIndex]||0)>0) rent-=t.meta.preBalances[b.accountIndex];
  const tk=x=>mineTok(x).reduce((a,b)=>a+Number(b.uiTokenAmount.uiAmount||0),0);
  return {walletSolDelta:solD, networkFeeSol:t.meta.fee/1e9, rentSol:rent/1e9, tokDelta:tk(t.meta.postTokenBalances)-tk(t.meta.preTokenBalances)}; }catch(e){return {err:String(e)}} }
for (const f of ['auto-data/CM65K38b.json','bounce-data/7GCihgDB.json']) {
  let s; try{ s=await (await fetch(S+f)).json(); }catch(e){ console.log(f,'ERR',String(e)); continue; }
  const c=(s.closed||[]).slice(-2);
  for (const t of c) { const o={...t}; for (const k of Object.keys(o)) if (typeof o[k]==='object'&&o[k]&&JSON.stringify(o[k]).length>400) o[k]='[big]';
    console.log('==',f, JSON.stringify(o).slice(0,2500));
    console.log('sellTx', JSON.stringify(await tx(t.sig)));
    const bs=t.buySig||t.openSig||t.pos?.sig; console.log('buyTx', bs, JSON.stringify(await tx(bs))); }
  console.log('rentLog', JSON.stringify((s.rentLog||[]).slice(-3)), 'solPrice', s.solPrice??s.sol??null);
}
try{ const h=await (await fetch(S+'audit-data/history.json')).json(); const arr=h.trades||h.list||h.closed||[];
  console.log('histKeys',Object.keys(h)); for (const t of arr.slice(-4)) console.log('hist',JSON.stringify(t).slice(0,1500)); }catch(e){console.log('hist ERR',String(e))}
