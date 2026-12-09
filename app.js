const $ = (id) => document.getElementById(id);
const FEED = '67784f72e95ac01337edb7d7bd5bbd1c03669101b7068a620df228ed4e52ef14';
const STALE_MS = 12_000;
const MAX_SAMPLES = 2200;
const storageKey = 'oil-pulse-paper-v1';
const state = {
  samples: [], marketData: null, market: null, series: null, lastMarketAt: 0, lastPythAt: 0,
  quoteSamples: [], signalMode: '', marketInFlight: false,
  currentPrice: null, benchmark: null, benchmarkKey: '', benchmarkSource: '', pythConfigured: null,
  signal: null, stableSignal: null, signalSince: 0, flipSince: 0, lastEntryAt: 0, paperCooldownUntil: 0,
  auto: true, timeframe: 1, trades: [], positions: [], balance: 100, realized: 0,
  equity: [100], marketError: '', pythError: '', reversal: null, tick: 0,
};

function loadLedger() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
    if (saved && Number.isFinite(saved.balance) && Array.isArray(saved.positions) && Array.isArray(saved.trades)) {
      state.balance = saved.balance; state.realized = Number(saved.realized) || 0;
      state.positions = saved.positions; state.trades = saved.trades; state.equity = saved.equity || [100];
      state.auto = saved.auto !== false;
    }
  } catch { /* Local demo data can be reset from the dashboard. */ }
}
function saveLedger() {
  try { localStorage.setItem(storageKey, JSON.stringify({ balance:state.balance, realized:state.realized, positions:state.positions, trades:state.trades.slice(0,300), equity:state.equity.slice(-500), auto:state.auto })); } catch {}
}
const money = (n) => Number.isFinite(n) ? `$${n.toFixed(2)}` : '—';
const priceText = (n) => Number.isFinite(n) ? n.toFixed(3) : '—';
const pctText = (n) => Number.isFinite(n) ? `${n >= 0 ? '+' : ''}${n.toFixed(3)}%` : '—';
function etTime(t, opts={hour:'numeric',minute:'2-digit',second:'2-digit'}) { return new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',...opts}).format(new Date(t)); }
function relativeAge(ms) { if (!ms || ms < 0) return '—'; if (ms < 1000) return 'just now'; if (ms < 60_000) return `${Math.floor(ms/1000)}s ago`; return `${Math.floor(ms/60_000)}m ago`; }
function toast(message) { const el=$('toast'); el.textContent=message; el.classList.add('show'); clearTimeout(toast.timer); toast.timer=setTimeout(()=>el.classList.remove('show'),2600); }
function recordPyth(item) {
  if (!item || !Number.isFinite(item.price) || item.price <= 0) return;
  const ts = Number(item.publishTime) * 1000;
  const last=state.samples[state.samples.length-1];
  if (last && ts <= last.t) { state.currentPrice=item.price; return; }
  state.samples.push({ t:ts, p:item.price }); if (state.samples.length>MAX_SAMPLES) state.samples.splice(0,state.samples.length-MAX_SAMPLES);
  state.currentPrice=item.price; state.lastPythAt=ts; state.pythError='';
}
async function fetchPyth() {
  if(state.pythConfigured===false) return;
  try {
    const r=await fetch('/api/pyth',{cache:'no-store'}); if(!r.ok) throw new Error(`Pyth HTTP ${r.status}`);
    const x=await r.json(); recordPyth(x);
  } catch(e) { state.pythError=e.message || 'Pyth unavailable'; }
}
async function fetchServiceStatus() {
  try { const r=await fetch('/api/status',{cache:'no-store'});const x=await r.json();state.pythConfigured=Boolean(x.pythConfigured);if(!state.pythConfigured)state.pythError='Pyth API key required · add PYTH_API_KEY in Render'; }
  catch { state.pythConfigured=false;state.pythError='Oil Pulse server unavailable'; }
}
async function fetchRoundBar(market, which='open') {
  if(!market)return null;
  try {
    const start=Date.parse(which==='open'?market.open_time:market.close_time)/1000;
    const candleStart=start-60;
    const r=await fetch(`/api/pyth-history?from=${Math.floor(candleStart-60)}&to=${Math.ceil(candleStart+120)}`,{cache:'no-store'});
    if(!r.ok)throw new Error(`Pyth history HTTP ${r.status}`);
    const data=await r.json(); if(data.s!=='ok'||!Array.isArray(data.t))return null;
    const i=data.t.findIndex(t=>Number(t)===Math.floor(candleStart));
    if(i<0||!Number.isFinite(Number(data.c?.[i])))return null;
    return {price:Number(data.c[i]),timestamp:Number(data.t[i]),source:'Pyth 1-minute candle close'};
  } catch(e) { state.pythError=e.message||'Pyth history unavailable'; return null; }
}
async function fetchMarket() {
  if(state.marketInFlight)return;
  state.marketInFlight=true;
  try {
    const r=await fetch('/api/market',{cache:'no-store'}); if(!r.ok) throw new Error(`Kalshi HTTP ${r.status}`);
    state.marketData=await r.json(); state.series=state.marketData.series; state.marketError='';
    const previous=state.market, prev=previous?.ticker; const incoming=state.marketData.market;
    if(incoming){state.lastMarketAt=Date.now();const q=marketYes(incoming);if(q){state.quoteSamples.push({t:state.lastMarketAt,p:(q.ask+q.bid)/2,bid:q.bid,ask:q.ask,ticker:incoming.ticker});state.quoteSamples=state.quoteSamples.filter(x=>x.t>Date.now()-10*60_000).slice(-120);}}
    if (incoming && prev!==incoming.ticker) {
      if(previous) await settlePriorWindow(previous);
      state.market=incoming;
      state.benchmark=null; state.benchmarkKey=''; state.benchmarkSource=''; state.signal=null; state.stableSignal=null; state.signalSince=0; state.flipSince=0;
      state.signalMode='';
      state.reversal=null;
      $('target-note').textContent='Waiting for open capture'; $('benchmark-status').textContent='Open capture required';
      const bar=await fetchRoundBar(state.market,'open');
      if(bar){state.benchmark=bar.price;state.benchmarkKey=state.market.ticker;state.benchmarkSource='Pyth 1-minute candle close';$('target-note').textContent='Exact 1-minute close';$('benchmark-status').textContent='Pyth candle close';}
    } else if(incoming) state.market=incoming;
    else {
      state.marketError='Kalshi API returned no open market';
      if(previous&&Date.parse(previous.close_time)<=Date.now()) { await settlePriorWindow(previous); state.market=null; }
      else if(!previous) state.market=null;
    }
  } catch(e) { state.marketError=e.message || 'Kalshi unavailable'; }
  finally { state.marketInFlight=false; }
}
function sampleAtOrBefore(seconds) {
  const now=state.samples.at(-1)?.t; if(!now) return null;
  let found=null; const cutoff=now-seconds*1000;
  for(let i=state.samples.length-1;i>=0;i--){if(state.samples[i].t<=cutoff){found=state.samples[i];break;}}
  return found;
}
function momentum(seconds) {
  const a=sampleAtOrBefore(seconds); const b=state.samples.at(-1);
  if(!a||!b||b.t-a.t<seconds*700) return null;
  return (b.p-a.p)/a.p*100;
}
function sampledPrices(intervalSeconds,count) {
  const end=state.samples.at(-1)?.t; if(!end)return [];
  const out=[];
  for(let i=count-1;i>=0;i--){const cutoff=end-i*intervalSeconds*1000;let found=null;for(let j=state.samples.length-1;j>=0;j--){if(state.samples[j].t<=cutoff){found=state.samples[j];break;}}if(found)out.push(found.p);}
  return out;
}
function ema(values,period) {
  if(!values.length)return [];
  const k=2/(period+1),out=[values[0]];
  for(let i=1;i<values.length;i++)out.push(values[i]*k+out[i-1]*(1-k));
  return out;
}
function relativeStrength(values) {
  if(values.length<15)return null;
  const diffs=values.slice(-15).slice(1).map((v,i)=>v-values.slice(-15)[i]);
  const gains=diffs.reduce((s,v)=>s+Math.max(0,v),0)/diffs.length;
  const losses=diffs.reduce((s,v)=>s+Math.max(0,-v),0)/diffs.length;
  if(losses===0)return gains===0?50:100;
  return 100-100/(1+gains/losses);
}
function fmtMom(x) { return x===null?'—':`${x>=0?'+':''}${x.toFixed(3)}%`; }
function setClass(el, n) { el.classList.remove('positive','negative','pnl-flat'); el.classList.add(n>0?'positive':n<0?'negative':'pnl-flat'); }
function marketYes(m=state.market) {
  if(!m) return null;
  const ask=Number(m.yes_ask_dollars), bid=Number(m.yes_bid_dollars);
  if(!Number.isFinite(ask)||!Number.isFinite(bid)||ask<=0||bid<=0||ask>=1||bid>=1||ask<bid)return null;
  return {ask,bid,yesBid:bid,noAsk:Number(m.no_ask_dollars)||Math.max(.01,1-bid),yesSize:Number(m.yes_ask_size_fp)||null,noSize:Number(m.no_ask_size_fp)||null};
}
function contractQuote(side, action='buy', market=state.market) {
  const q=marketYes(market); if(!q) return null;
  if(side==='UP') return action==='buy'?q.ask:q.bid;
  const noBid=Number(market?.no_bid_dollars);
  const noAsk=Number(market?.no_ask_dollars);
  if(action==='buy') return noAsk>0?noAsk:Math.max(.01,1-q.bid);
  return noBid>0?noBid:Math.max(.01,1-q.ask);
}
function feePerContract(price) { return .07*price*(1-price); }
function roundedFee(price,contracts) { const multiplier=Number(state.series?.fee_multiplier)||1; return Math.ceil((multiplier*.07*contracts*price*(1-price))*100-1e-8)/100; }
function estimatedSlippage(price, market=state.market) { const q=marketYes(market); const spread=q?Math.max(0,q.ask-q.bid):.04; return Math.min(.025,Math.max(.005,spread*.3)); }
function quoteMomentum(seconds) {
  const now=Date.now(), ticker=state.market?.ticker;
  const recent=state.quoteSamples.filter(x=>x.ticker===ticker&&x.t>now-60_000);
  const latest=recent.at(-1); if(!latest||now-latest.t>8_000||latest.ask-latest.bid>.08)return null;
  const first=recent.find(x=>x.t<=latest.t-seconds*1000);
  if(!first||latest.t-first.t<seconds*700)return null;
  return {move:latest.p-first.p,mid:latest.p,spread:latest.ask-latest.bid,age:now-latest.t,samples:recent};
}
function getIndicators() {
  const mom={5:momentum(5),15:momentum(15),30:momentum(30),60:momentum(60),180:momentum(180),300:momentum(300)};
  const prices=state.samples.filter(s=>s.t>Date.now()-180_000).map(s=>s.p);
  const fiveMinute=state.samples.filter(s=>s.t>Date.now()-300_000).map(s=>s.p);
  const hi=prices.length?Math.max(...prices):null,lo=prices.length?Math.min(...prices):null;
  const resistance=fiveMinute.length?Math.max(...fiveMinute):null,support=fiveMinute.length?Math.min(...fiveMinute):null;
  const current=state.currentPrice; const range=hi&&lo?((hi-lo)/current*100):null;
  const accel=mom[5]!==null&&mom[30]!==null?mom[5]-mom[30]/6:null;
  const rsiValues=sampledPrices(15,15),rsi=relativeStrength(rsiValues);
  const macdPrices=sampledPrices(5,61); let macdHist=null;
  if(macdPrices.length>=35){const fast=ema(macdPrices,12),slow=ema(macdPrices,26),line=fast.map((v,i)=>v-slow[i]),signal=ema(line.slice(-26),9);macdHist=(line.at(-1)-signal.at(-1))/current*100;}
  let up=50, evidence=[];
  const add=(label,value,weight)=>{ if(value===null)return; up+=Math.max(-weight,Math.min(weight,value*weight*8)); evidence.push(`${label}: ${value>=0?'upward':'downward'} ${Math.abs(value).toFixed(3)}% price move.`); };
  add('5s momentum',mom[5],8); add('15s momentum',mom[15],10); add('30s momentum',mom[30],10); add('1m momentum',mom[60],8); add('3m momentum',mom[180],5); add('5m momentum',mom[300],4);
  if(accel!==null){up+=Math.max(-7,Math.min(7,accel*200));evidence.push(`Acceleration ${accel>=0?'increasing':'fading'} across short vs 30s momentum.`);}
  if(rsi!==null){if(rsi<32)up+=4;else if(rsi>68)up-=4;evidence.push(`RSI(14) ${rsi.toFixed(1)}${rsi<32?' · oversold bias':rsi>68?' · overbought bias':''}.`);}
  if(macdHist!==null){up+=Math.max(-4,Math.min(4,macdHist*350));evidence.push(`MACD histogram ${macdHist>=0?'positive':'negative'} at ${macdHist>=0?'+':''}${macdHist.toFixed(4)}%.`);}
  let gap=null, remaining=null;
  if(state.benchmark!==null && state.market){gap=current-state.benchmark; remaining=Math.max(0,(Date.parse(state.market.close_time)-Date.now())/1000); const normalized=gap/Math.max(.025,(range||.05)*current/100); up+=Math.max(-10,Math.min(10,normalized*2.6)); evidence.push(`Round gap ${gap>=0?'+':''}${gap.toFixed(3)} USD versus the open benchmark.`);}
  if(prices.length>8){const fromLow=(current-lo)/Math.max(.001,hi-lo);up+=(fromLow-.5)*8;evidence.push(`Position in recent 3m range: ${(fromLow*100).toFixed(0)}% from low.`);}
  if(support!==null&&resistance!==null&&current>0){const supportGap=(current-support)/current*100,resistanceGap=(resistance-current)/current*100;if(supportGap<.08)up+=2;if(resistanceGap<.08)up-=2;evidence.push(`5m support ${support.toFixed(3)} · resistance ${resistance.toFixed(3)} USD.`);}
  const quote=marketYes();
  if(quote){const fair=quote.ask;const mkt=(fair-.5)*2; up+=(mkt*6); evidence.push(`Kalshi YES ask ${Math.round(fair*100)}¢; book is used as a modest price input.`);}
  if(remaining!==null){const proximity=Math.abs(gap||0); if(proximity<.02){up+=0;evidence.push('Price is near the round benchmark; direction is treated as uncertain.');} else if(remaining<45){up+=Math.sign(gap)*Math.min(5,proximity*20);evidence.push(`${Math.ceil(remaining)}s remain; benchmark side receives a small time-weighted adjustment.`);}}
  up=Math.round(Math.min(88,Math.max(12,up))); let confidence=Math.abs(up-50)*2;
  const enough=state.samples.length>8&&mom[5]!==null&&mom[15]!==null;
  const pythValid=state.market&&state.benchmark!==null&&Date.now()-state.lastPythAt<STALE_MS&&Date.now()-state.lastMarketAt<20_000&&enough;
  const q5=quoteMomentum(5), q12=quoteMomentum(12), q30=quoteMomentum(30);
  const sameDirection=Boolean(q5&&q12&&Math.sign(q5.move)===Math.sign(q12.move)&&Math.abs(q12.move)>=.012);
  const quoteValid=Boolean(state.market&&quote&&Date.now()-state.lastMarketAt<8_000&&q5&&q12&&sameDirection&&q12.samples.length>=5&&q12.spread<=.08);
  let quoteUp=50,quoteEvidence=[];
  if(quoteValid){
    const aligned=q30&&Math.sign(q30.move)===Math.sign(q12.move);
    quoteUp+=Math.max(-22,Math.min(22,q12.move*550));
    quoteUp+=Math.max(-10,Math.min(10,q5.move*300));
    quoteUp+=aligned?5:0;
    quoteUp=Math.round(Math.max(15,Math.min(85,quoteUp)));
    quoteEvidence=[`Kalshi YES midpoint moved ${(q12.move*100)>=0?'+':''}${(q12.move*100).toFixed(1)}¢ over 12s; 5s direction agrees.`,aligned?'The 30s quote trend agrees.':'The 30s trend is not used as confirmation; only recent 5s and 12s movement agree.',`Kalshi YES midpoint ${Math.round(q12.mid*100)}¢ with ${(q12.spread*100).toFixed(1)}¢ spread.`,`Quote-only heuristic score · not a probability or Pyth settlement prediction.`];
  }
  const valid=Boolean(pythValid||quoteValid);
  const useQuoteOnly=!pythValid&&quoteValid;
  if(useQuoteOnly){up=quoteUp;evidence=quoteEvidence;}
  const direction=up>=50?'UP':'DOWN'; const strength=direction==='UP'?up:100-up;
  return {mom,accel,hi,lo,range,gap,remaining,rsi,macdHist,support,resistance,up,down:100-up,confidence,direction,strength,evidence,valid,quote,quoteMove15:q12?.move??null,mode:useQuoteOnly?'kalshi':'pyth'};
}
function updateSignal(ind) {
  if(ind.mode!==state.signalMode){state.signalMode=ind.mode;state.stableSignal=null;state.signal=null;state.flipSince=0;}
  const next=ind.valid&&ind.strength>=58?ind.direction:null; const now=Date.now();
  if(next===state.stableSignal){state.flipSince=0;return;}
  if(!next){state.stableSignal=null;state.signal=null;state.flipSince=0;return;}
  if(!state.flipSince) state.flipSince=now;
  const needed=state.stableSignal?5_000:1_500;
  if(now-state.flipSince>=needed){
    const old=state.stableSignal;state.stableSignal=next;state.signalSince=now;state.flipSince=0;
    if(old&&old!==next){state.reversal={from:old,to:next,at:now};$('reversal-title').textContent=`${old} → ${next} reversal confirmed`; $('reversal-copy').textContent=`Confirmed after multiple signal checks at ${etTime(now)} ET. Auto paper position may close and reverse.`;}
  }
}
function marketLabel() { return state.market?.ticker || 'KXWTI15M'; }
function addTrade({side,action,price,size,pnl=0,reason,fee=0,contracts=0,market=marketLabel()}) {
  state.trades.unshift({id:crypto.randomUUID?.()||String(Date.now()+Math.random()),time:Date.now(),market,side,action,price,size,pnl,reason,fee,contracts});
}
function enterPosition(side, reason) {
  const ask=contractQuote(side,'buy'); if(!Number.isFinite(ask)||ask<=0||ask>=1||!state.market)return;
  const budget=Math.max(1,Math.min(100,Number($('size-input').value)||10,state.balance));
  const slip=estimatedSlippage(ask), fee=feePerContract(ask);
  const contracts=budget/(ask+slip+fee), feeTotal=roundedFee(ask,contracts), total=contracts*(ask+slip)+feeTotal;
  if(total>state.balance||contracts<=0)return;
  state.balance-=total;
  const pos={id:crypto.randomUUID?.()||String(Date.now()),side,entry:ask+slip,entryQuote:ask,contracts,cost:total,entryFee:feeTotal,slippage:slip,marketTicker:marketLabel(),opened:Date.now(),reason};
  state.positions.push(pos); state.lastEntryAt=Date.now(); addTrade({side,action:'BUY',price:pos.entry,size:total,reason,fee:pos.entryFee,contracts});
  saveLedger(); toast(`Paper ${side} opened · ${money(total)} simulated`);
}
function estimatedPositionPnl(pos, market=state.market) {
  const exit=contractQuote(pos.side,'sell',market);
  if(!Number.isFinite(exit))return null;
  const net=Math.max(0,pos.contracts*Math.max(0,exit-estimatedSlippage(exit))-roundedFee(exit,pos.contracts));
  return {exit,pnl:net-pos.cost};
}
function closePosition(pos,reason,settleSide=null,marketOverride=null,quoteMarket=state.market) {
  let exit;
  if(settleSide){exit=pos.side===settleSide?1:0;}
  else exit=contractQuote(pos.side,'sell',quoteMarket);
  if(!Number.isFinite(exit))return;
  const slippage=settleSide?0:estimatedSlippage(exit,quoteMarket);
  const fee=settleSide?0:roundedFee(exit,pos.contracts);
  const proceeds=Math.max(0,pos.contracts*Math.max(0,exit-slippage)-fee);
  const pnl=proceeds-pos.cost; state.balance+=proceeds; state.realized+=pnl;
  addTrade({side:pos.side,action:'SELL',price:Math.max(0,exit-slippage),size:proceeds,pnl,reason,fee,contracts:pos.contracts,market:marketOverride||pos.marketTicker});
  state.positions=state.positions.filter(x=>x.id!==pos.id);
  if(reason==='Manual cash out at profit'||reason==='Automatic take-profit')state.paperCooldownUntil=Date.now()+30_000;
  state.equity.push(state.balance+state.positions.reduce((s,p)=>s+p.cost,0)); saveLedger();
}
async function settlePriorWindow(market) {
  const bar=await fetchRoundBar(market,'close');
  const open=market.ticker===state.benchmarkKey?state.benchmark:null;
  const outcome=bar&&open!==null?(bar.price>=open?'UP':'DOWN'):null;
  [...state.positions].filter(p=>p.marketTicker===market.ticker).forEach(p=>{
    if(outcome) closePosition(p,`Round settled ${outcome}`,outcome,market.ticker,market);
    else closePosition(p,'Window ended · Kalshi quote estimate',null,market.ticker,market);
  });
}
function runPaper(ind) {
  if(!state.auto)return;
  for(const pos of [...state.positions]) {
    if(pos.marketTicker!==marketLabel())continue;
    const mark=estimatedPositionPnl(pos);
    const target=Math.max(1, pos.cost*0.05);
    if(mark&&mark.pnl>=target){closePosition(pos,'Automatic take-profit');toast(`Paper profit locked · ${money(mark.pnl)} net after estimated costs`);return;}
  }
  if(!ind.valid||!state.stableSignal||Date.now()<state.paperCooldownUntil)return;
  if(state.positions.length&&state.positions[0].marketTicker!==marketLabel())return;
  const current=state.positions[0];
  if(current&&state.stableSignal!==current.side){closePosition(current,`Confirmed reversal to ${state.stableSignal}`);}
  if(!state.positions.length&&state.stableSignal&&Date.now()-state.lastEntryAt>8_000)enterPosition(state.stableSignal,ind.mode==='kalshi'?'Confirmed Kalshi quote momentum':'Confirmed Pyth signal');
}
function updateMarketUI() {
  const m=state.market; const status=$('market-status'); const dot=$('market-dot');
  if(!m){status.textContent=state.marketError?'NO MARKET':'NO OPEN WINDOW';dot.style.background=state.marketError?'var(--red)':'var(--amber)';$('market-ticker').textContent=state.marketError?state.marketError:'KXWTI15M · no active window returned by Kalshi';$('countdown').textContent='--:--';$('round-time').textContent='No current market window';$('yes-ask').textContent='—';$('no-ask').textContent='—';$('market-liquidity').textContent='No active market';$('rules-text').textContent=state.marketError?`Kalshi public market data unavailable: ${state.marketError}. Auto-reconnect is active.`:'No active KXWTI15M market is currently open. The next window will appear automatically.';return;}
  status.textContent=state.marketError?'STALE':'OPEN';dot.style.background=state.marketError?'var(--amber)':'var(--green)';
  $('market-ticker').textContent=m.ticker||'KXWTI15M';$('kalshi-link').href=`https://kalshi.com/markets/kxwti15m/${encodeURIComponent(m.event_ticker||m.ticker||'')}`;
  const start=Date.parse(m.open_time),end=Date.parse(m.close_time),remain=Math.max(0,(end-Date.now())/1000);
  $('countdown').textContent=`${String(Math.floor(remain/60)).padStart(2,'0')}:${String(Math.floor(remain%60)).padStart(2,'0')}`;
  $('round-time').textContent=`${etTime(start,{hour:'numeric',minute:'2-digit'})}–${etTime(end,{hour:'numeric',minute:'2-digit'})} ET · opened ${etTime(start)}`;
  const q=marketYes(); if(q){$('yes-ask').textContent=`${Math.round(q.ask*100)}¢`;$('no-ask').textContent=`${Math.round(q.noAsk*100)}¢`;$('market-liquidity').textContent=`YES size ${Number(m.yes_ask_size_fp)||'—'} · NO size ${Number(m.no_ask_size_fp)||'—'}`;$('market-updated').textContent=`Kalshi · ${relativeAge(Date.now()-state.lastMarketAt)}`;} else {$('yes-ask').textContent='—';$('no-ask').textContent='—';$('market-liquidity').textContent='Quote unavailable';}
  if(state.series?.rules_primary){$('rules-text').textContent=state.series.rules_primary;}
  else if(m.rules_primary){$('rules-text').textContent=m.rules_primary;}
  $('rule-refresh').textContent=` · Last fetched ${etTime(state.lastMarketAt)}`;
}
function updateUI() {
  const now=Date.now(); $('et-clock').textContent=`${etTime(now)} ET`;
  const p=state.currentPrice; $('current-price').textContent=priceText(p); $('chart-last').textContent=priceText(p);
  const fresh=now-state.lastPythAt; $('freshness').textContent=state.lastPythAt?relativeAge(fresh):'—';
  const stale=fresh>STALE_MS; $('pyth-status').textContent=state.pythConfigured===false?'Setup required · set PYTH_API_KEY':state.pythError?`Reconnecting · ${state.pythError}`:stale?'No recent update · reconnecting':'Live updates · 2.5s polling';
  $('pyth-dot').className=stale?'status-dot stale':'status-dot';$('pyth-dot').style.background=stale?'var(--red)':'var(--green)';
  if(!state.pythError&&!stale)$('pyth-status').textContent='Live updates · 2.5s polling';
  $('target-price').textContent=priceText(state.benchmark); $('benchmark-status').textContent=state.benchmark?state.benchmarkSource:'Open capture required';
  $('target-note').textContent=state.benchmark?`Captured ${state.market?etTime(Date.parse(state.market.open_time)):''} ET`:'No open-time observation yet';
  if(Number.isFinite(p)&&Number.isFinite(state.benchmark)){const gap=p-state.benchmark;$('price-gap').textContent=`${gap>=0?'+':''}${gap.toFixed(3)}`;$('gap-percent').textContent=pctText(gap/state.benchmark*100);const pill=$('price-change-pill');pill.textContent=`${gap>=0?'+':''}${gap.toFixed(3)}`;pill.className=`pill ${gap>=0?'positive':'negative'}`;$('price-change-label').textContent='vs round open';$('chart-open').textContent=priceText(state.benchmark);}else{$('price-gap').textContent='—';$('gap-percent').textContent='—';$('price-change-pill').textContent='—';$('chart-open').textContent='—';}
  const ind=getIndicators(); updateSignal(ind); runPaper(ind);
  $('up-score').textContent=ind.valid?`${ind.up}/100`:'—'; $('down-score').textContent=ind.valid?`${ind.down}/100`:'—'; $('up-bar').style.width=ind.valid?`${ind.up}%`:'0%'; $('down-bar').style.width=ind.valid?`${ind.down}%`:'0%';
  $('engine-state').textContent=!ind.valid?'WARMING UP':ind.mode==='kalshi'?'KALSHI QUOTE PAPER':state.stableSignal?`${state.stableSignal} ACTIVE`:'EVALUATING';$('engine-state').style.color=state.stableSignal==='UP'?'var(--green)':state.stableSignal==='DOWN'?'var(--red)':ind.mode==='kalshi'?'var(--amber)':'';
  const call=$('signal-call'); if(!ind.valid){call.innerHTML='<span class="call-icon">…</span><div><b>Waiting for reliable data</b><small>Paper entries need fresh Pyth benchmark data or at least 12 seconds of consistent, liquid Kalshi quote movement.</small></div>';} else if(state.stableSignal){call.innerHTML=`<span class="call-icon" style="color:${state.stableSignal==='UP'?'var(--green)':'var(--red)'}">${state.stableSignal==='UP'?'↑':'↓'}</span><div><b>${state.stableSignal} ${ind.mode==='kalshi'?'quote-only ':''}signal · ${ind.strength}/100 trend score</b><small>${ind.mode==='kalshi'?'Kalshi odds movement only; this score is not a probability and does not measure WTI price or settlement direction.':'Pyth-based heuristic with reversal confirmation.'} Paper simulation only.</small></div>`;}else{call.innerHTML=`<span class="call-icon">↔</span><div><b>No strong directional edge</b><small>${ind.mode==='kalshi'?'Recent Kalshi quote movement is too weak, wide, or mixed; no entry is forced.':'Both sides remain under the confidence threshold; the engine keeps reassessing.'}</small></div>`;}
  const pairs=[[5,'m-5s'],[15,'m-15s'],[30,'m-30s'],[60,'m-1m'],[180,'m-3m'],[300,'m-5m']];pairs.forEach(([n,id])=>{$(id).textContent=ind.mode==='kalshi'?'—':fmtMom(ind.mom[n]);$(id).className=ind.mode==='kalshi'?'muted':ind.mom[n]>0?'positive':ind.mom[n]<0?'negative':'';});
  $('rsi14').textContent=ind.rsi===null?'—':ind.rsi.toFixed(1);$('rsi14').className=ind.rsi!==null&&ind.rsi<32?'positive':ind.rsi!==null&&ind.rsi>68?'negative':'';
  $('macd').textContent=ind.macdHist===null?'—':`${ind.macdHist>=0?'+':''}${ind.macdHist.toFixed(4)}%`;$('macd').className=ind.macdHist>0?'positive':ind.macdHist<0?'negative':'';
  $('support').textContent=ind.support===null?'—':priceText(ind.support);$('resistance').textContent=ind.resistance===null?'—':priceText(ind.resistance);
  $('pressure').textContent=ind.mode==='kalshi'?(ind.quoteMove15===null?'Kalshi quote estimate unavailable':ind.quoteMove15>0?'Upward Kalshi quote estimate':ind.quoteMove15<0?'Downward Kalshi quote estimate':'Balanced Kalshi quote estimate'):ind.mom[5]===null?'Price-based estimate unavailable':ind.mom[5]>0?'Upward price estimate':ind.mom[5]<0?'Downward price estimate':'Balanced price estimate';
  $('volatility').textContent=ind.mode==='kalshi'?'Unavailable · no Pyth feed':ind.range===null?'—':`${ind.range.toFixed(3)}% · 3m range`;
  $('evidence-list').innerHTML=ind.valid?ind.evidence.slice(0,5).map(x=>`<li>${x}</li>`).join(''):'<li>Waiting for a valid open benchmark or enough fresh Kalshi quote samples.</li><li>Order-flow is unavailable; any pressure reading is a price or quote estimate.</li>';
  const samples=state.samples.filter(s=>s.t>=Date.now()-Number(state.timeframe)*60_000); const values=samples.map(s=>s.p); $('chart-high').textContent=values.length?priceText(Math.max(...values)):'—';$('chart-low').textContent=values.length?priceText(Math.min(...values)):'—';$('chart-empty').style.display=values.length>1?'none':'grid';
  drawPriceChart(samples); updateLedgerUI(); updateMarketUI();
}
function drawPriceChart(samples) {
  const canvas=$('price-chart'),ctx=canvas.getContext('2d'); const rect=canvas.getBoundingClientRect(); const dpr=window.devicePixelRatio||1;
  if(rect.width<1||rect.height<1)return;canvas.width=Math.round(rect.width*dpr);canvas.height=Math.round(rect.height*dpr);ctx.scale(dpr,dpr);
  const w=rect.width,h=rect.height,pad={l:8,r:48,t:12,b:18},cw=w-pad.l-pad.r,ch=h-pad.t-pad.b;
  ctx.clearRect(0,0,w,h); ctx.font='9px DM Mono, monospace';ctx.lineWidth=1;
  for(let i=0;i<4;i++){const y=pad.t+ch*i/3;ctx.strokeStyle='#1e2a34';ctx.beginPath();ctx.moveTo(pad.l,y);ctx.lineTo(w-pad.r,y);ctx.stroke();}
  if(samples.length<2)return;
  const vals=samples.map(s=>s.p); if(state.benchmark!==null)vals.push(state.benchmark);
  let min=Math.min(...vals),max=Math.max(...vals);if(max-min<.008){const mid=(max+min)/2;min=mid-.004;max=mid+.004;}const x=i=>pad.l+i*cw/(samples.length-1),y=v=>pad.t+(max-v)*ch/(max-min);
  if(state.benchmark!==null&&state.benchmark>=min&&state.benchmark<=max){ctx.setLineDash([4,4]);ctx.strokeStyle='#d1ad60';ctx.beginPath();ctx.moveTo(pad.l,y(state.benchmark));ctx.lineTo(w-pad.r,y(state.benchmark));ctx.stroke();ctx.setLineDash([]);ctx.fillStyle='#d5b76e';ctx.fillText(state.benchmark.toFixed(3),w-pad.r+5,y(state.benchmark)+3);}
  const up=samples.at(-1).p>=samples[0].p;ctx.strokeStyle=up?'#33d69f':'#ff7277';ctx.lineWidth=1.8;ctx.beginPath();samples.forEach((s,i)=>i?ctx.lineTo(x(i),y(s.p)):ctx.moveTo(x(i),y(s.p)));ctx.stroke();
  ctx.lineTo(x(samples.length-1),pad.t+ch);ctx.lineTo(pad.l,pad.t+ch);ctx.closePath();const grad=ctx.createLinearGradient(0,pad.t,0,pad.t+ch);grad.addColorStop(0,up?'#33d69f2c':'#ff72772c');grad.addColorStop(1,'#0b121700');ctx.fillStyle=grad;ctx.fill();
  ctx.fillStyle='#72818c';for(let i=0;i<4;i++){const v=max-(max-min)*i/3;ctx.fillText(v.toFixed(3),w-pad.r+5,pad.t+ch*i/3+3);}
}
function drawPnlChart() {
  const canvas=$('pnl-chart'),ctx=canvas.getContext('2d'),r=canvas.getBoundingClientRect(),dpr=window.devicePixelRatio||1;if(r.width<1)return;
  canvas.width=Math.round(r.width*dpr);canvas.height=Math.round(r.height*dpr);ctx.scale(dpr,dpr);const w=r.width,h=r.height,p=4,values=state.equity.length?state.equity:[100],min=Math.min(100,...values),max=Math.max(100,...values),lo=min===max?min-1:min-(max-min)*.1,hi=min===max?max+1:max+(max-min)*.1;
  ctx.clearRect(0,0,w,h);ctx.strokeStyle='#1d2932';ctx.beginPath();ctx.moveTo(0,h/2);ctx.lineTo(w,h/2);ctx.stroke();ctx.beginPath();values.forEach((v,i)=>{const x=p+i*(w-2*p)/Math.max(1,values.length-1),y=p+(hi-v)*(h-2*p)/(hi-lo);i?ctx.lineTo(x,y):ctx.moveTo(x,y);});ctx.strokeStyle=values.at(-1)>=100?'#33d69f':'#ff7277';ctx.lineWidth=1.6;ctx.stroke();
}
function updateLedgerUI() {
  let u=0,exposure=0; const rows=[];
  state.positions.forEach(pos=>{const mark=contractQuote(pos.side,'sell');const estimate=estimatedPositionPnl(pos);const pnl=estimate?.pnl??-pos.cost;const val=pos.cost+pnl;u+=pnl;exposure+=pos.cost;const cashout=pnl>0?`<button class="cashout-button" data-cashout="${escapeHtml(pos.id)}">Cash out +${money(pnl)}</button>`:'<button class="cashout-button" disabled>Cash out when green</button>';rows.push(`<tr><td><span class="side-chip ${pos.side==='UP'?'side-up':'side-down'}">${pos.side}</span> · ${escapeHtml(pos.marketTicker)}</td><td>${Math.round(pos.entry*100)}¢</td><td>${Number.isFinite(mark)?Math.round(mark*100)+'¢':'—'}</td><td>${money(pos.cost)}</td><td class="${pnl>=0?'positive':'negative'}">${money(pnl)}</td><td>${etTime(pos.opened)}</td><td>${cashout}</td></tr>`);});
  $('positions-body').innerHTML=rows.join('')||'<tr><td colspan="7" class="empty-row">No open simulated positions</td></tr>';$('position-count').textContent=String(state.positions.length);$('balance').textContent=money(state.balance);$('realized').textContent=money(state.realized);setClass($('realized'),state.realized);$('unrealized').textContent=money(u);setClass($('unrealized'),u);$('exposure').textContent=money(exposure);
  $('stat-pnl').textContent=money(state.realized);setClass($('stat-pnl'),state.realized);const wins=state.trades.filter(t=>t.action==='SELL'&&t.pnl>0).length,losses=state.trades.filter(t=>t.action==='SELL'&&t.pnl<0).length,closed=wins+losses;$('win-rate').textContent=closed?`${(wins/closed*100).toFixed(1)}%`:'—';$('win-loss').textContent=`${wins} / ${losses}`;$('trade-count').textContent=String(state.trades.filter(t=>t.action==='BUY').length);$('equity-value').textContent=money(state.balance+exposure+u);$('history-count').textContent=String(state.trades.length);
  $('positions-body').querySelectorAll('[data-cashout]').forEach(button=>button.addEventListener('click',()=>{const pos=state.positions.find(p=>p.id===button.dataset.cashout);if(!pos)return;const estimate=estimatedPositionPnl(pos);if(!estimate||estimate.pnl<=0){toast('Cash out is available when the estimated net return is positive');return;}closePosition(pos,'Manual cash out at profit');updateLedgerUI();toast(`Paper profit locked · ${money(estimate.pnl)} net after estimated costs`);}));
  $('history-body').innerHTML=state.trades.map(t=>`<tr><td>${etTime(t.time)}</td><td>${escapeHtml(t.market)}</td><td><span class="side-chip ${t.side==='UP'?'side-up':'side-down'}">${t.side}</span></td><td>${t.action}</td><td>${Math.round(t.price*100)}¢</td><td>${money(t.size)}</td><td class="${t.pnl>0?'positive':t.pnl<0?'negative':''}">${t.action==='SELL'?money(t.pnl):'—'}</td><td>${escapeHtml(t.reason)}</td></tr>`).join('')||'<tr><td colspan="8" class="empty-row">No simulated trades yet</td></tr>';
  drawPnlChart();
}
function escapeHtml(value) { return String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function emergencyStop() { state.auto=!state.auto;if(!state.auto)[...state.positions].forEach(p=>closePosition(p,'Emergency stop'));const b=$('pause-btn');b.textContent=state.auto?'Ⅱ':'▶';b.title=state.auto?'Emergency stop':'Resume paper auto-trading';$('paper-state').innerHTML=state.auto?'<i></i> Auto paper mode active':'<i style="background:var(--red)"></i> Auto paper mode stopped';saveLedger();toast(state.auto?'Paper simulation resumed':'Emergency stop · simulated positions closed'); }
function resetLedger() { if(!confirm('Reset the paper account to $100 and clear its simulated history?'))return;state.balance=100;state.realized=0;state.positions=[];state.trades=[];state.equity=[100];state.auto=true;saveLedger();updateUI();toast('Paper account reset to $100'); }
function init() {
  loadLedger(); $('pause-btn').textContent=state.auto?'Ⅱ':'▶';$('paper-state').innerHTML=state.auto?'<i></i> Auto paper mode active':'<i style="background:var(--red)"></i> Auto paper mode stopped';
  $('pause-btn').addEventListener('click',emergencyStop);$('reset-btn').addEventListener('click',resetLedger);
  $('clear-history').addEventListener('click',()=>{state.trades=[];state.equity=[state.balance];saveLedger();updateLedgerUI();toast('Trade history cleared');});
  document.querySelectorAll('.tf').forEach(b=>b.addEventListener('click',()=>{document.querySelectorAll('.tf').forEach(x=>x.classList.remove('active'));b.classList.add('active');state.timeframe=Number(b.dataset.tf);updateUI();}));
  window.addEventListener('resize',()=>{drawPriceChart(state.samples.filter(s=>s.t>=Date.now()-state.timeframe*60_000));drawPnlChart();});
  fetchServiceStatus().then(()=>fetchPyth());fetchMarket();setInterval(fetchPyth,2500);setInterval(fetchMarket,2500);setInterval(updateUI,1000);updateUI();
}
init();
