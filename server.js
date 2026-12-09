import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || 10000);
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const PYTH = 'https://hermes.pyth.network';
const FEED = '67784f72e95ac01337edb7d7bd5bbd1c03669101b7068a620df228ed4e52ef14';
const types = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.json':'application/json; charset=utf-8', '.svg':'image/svg+xml' };
let marketCache = { data:null, fetchedAt:0, promise:null };
let seriesCache = { data:null, fetchedAt:0, promise:null };

async function upstream(url, auth=false) {
  const h = { accept: 'application/json' };
  if (auth && process.env.PYTH_API_KEY) h.authorization = `Bearer ${process.env.PYTH_API_KEY}`;
  const res = await fetch(url, { headers: h, signal: AbortSignal.timeout(8500) });
  if (!res.ok) throw new Error(`Upstream returned ${res.status}`);
  return res.json();
}
async function getMarketSnapshot() {
  const now=Date.now();
  if(marketCache.data&&now-marketCache.fetchedAt<2200)return marketCache.data;
  if(marketCache.promise)return marketCache.promise;
  marketCache.promise=(async()=>{
    try {
      const seriesTask=Date.now()-seriesCache.fetchedAt<15*60_000&&seriesCache.data
        ?Promise.resolve(seriesCache.data)
        :seriesCache.promise||upstream(`${KALSHI}/series/KXWTI15M`).then(x=>{seriesCache={data:x,fetchedAt:Date.now(),promise:null};return x;}).catch(e=>{seriesCache.promise=null;throw e;});
      if(!seriesCache.promise&&Date.now()-seriesCache.fetchedAt>=15*60_000)seriesCache.promise=seriesTask;
      const [series,markets]=await Promise.all([seriesTask,upstream(`${KALSHI}/markets?series_ticker=KXWTI15M&status=open&limit=20`)]);
      const open=(markets.markets||[]).filter(m=>m.status==='active'||m.status==='open').sort((a,b)=>Date.parse(a.open_time)-Date.parse(b.open_time));
      const timestamp=Date.now(),market=open.find(m=>Date.parse(m.open_time)<=timestamp&&Date.parse(m.close_time)>timestamp)||open[0]||null;
      marketCache={data:{fetchedAt:new Date(timestamp).toISOString(),fetchedAtMs:timestamp,series:series.series||null,market,markets:open.slice(0,8),source:'Kalshi public market API'},fetchedAt:timestamp,promise:null};
      return marketCache.data;
    } catch(e) { marketCache.promise=null;throw e; }
  })();
  return marketCache.promise;
}
const server = http.createServer(async (req, res) => {
  const headers = { 'Access-Control-Allow-Origin':'*', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' };
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/healthz') { res.writeHead(200, { ...headers, 'Content-Type':'application/json' }); res.end(JSON.stringify({ ok:true, service:'oil-pulse', mode:'paper-only' })); return; }
    if (url.pathname === '/api/status') { res.writeHead(200, { ...headers, 'Content-Type':'application/json' }); res.end(JSON.stringify({ pythConfigured:Boolean(process.env.PYTH_API_KEY), paperOnly:true })); return; }
    if (url.pathname === '/api/market') {
      const body=await getMarketSnapshot();
      res.writeHead(200, { ...headers, 'Content-Type':'application/json' }); res.end(JSON.stringify(body)); return;
    }
    if (url.pathname === '/api/pyth') {
      if (!process.env.PYTH_API_KEY) throw new Error('Pyth API key not configured on this service');
      const data = await upstream(`${PYTH}/v2/updates/price/latest?ids%5B%5D=${FEED}&parsed=true`, true);
      const parsed = data.parsed?.find(x => x.id?.toLowerCase() === FEED) || data.parsed?.[0];
      if (!parsed?.price) throw new Error('PYTHOIL feed was not present in Pyth response');
      const p = parsed.price;
      const price = Number(p.price) * 10 ** Number(p.expo);
      if (!Number.isFinite(price) || price <= 0) throw new Error('Pyth returned an invalid price');
      const body = { price, publishTime:Number(p.publish_time), fetchedAt:Date.now(), confidence:Number(p.conf)*10**Number(p.expo), feedId:FEED, symbol:'Commodities.Index.PYTHOIL/USD', source:'Pyth Hermes' };
      res.writeHead(200, { ...headers, 'Content-Type':'application/json' }); res.end(JSON.stringify(body)); return;
    }
    if (url.pathname === '/api/pyth-history') {
      if (!process.env.PYTH_API_KEY) throw new Error('Pyth API key not configured on this service');
      const from = Number(url.searchParams.get('from')), to = Number(url.searchParams.get('to'));
      if (!Number.isInteger(from) || !Number.isInteger(to) || to < from || to-from > 1200) throw new Error('Invalid history range');
      const historyUrl = `https://pyth.dourolabs.app/v1/fixed_rate@1000ms/history?symbol=${encodeURIComponent('Commodities.Index.PYTHOIL/USD')}&from=${from}&to=${to}&resolution=1`;
      const data = await upstream(historyUrl, true);
      res.writeHead(200, { ...headers, 'Content-Type':'application/json' }); res.end(JSON.stringify(data)); return;
    }
    const pathname = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\]|\.\.(?:[/\\]|$))+/, '');
    const filename = pathname === '' ? 'index.html' : pathname;
    const body = await readFile(join(root, filename));
    res.writeHead(200, { ...headers, 'Content-Type':types[extname(filename)] || 'application/octet-stream' }); res.end(body);
  } catch (error) {
    const isApi = req.url.startsWith('/api/');
    res.writeHead(isApi ? 503 : 404, { ...headers, 'Content-Type':'application/json' });
    res.end(JSON.stringify({ error:error.message || 'Request failed' }));
  }
});
server.listen(port, '0.0.0.0', () => console.log(`Oil Pulse listening on ${port}`));
