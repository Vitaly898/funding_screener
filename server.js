import http from 'node:http';
import {readFileSync,mkdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {makeVenue,json} from './venues.js';
import {createDivergenceScan} from './adapters/divergences.js';
import {HOUR,WINDOW_DAYS,spread,pairHistory,legRate,comparable} from './public/metrics.js';

const config = JSON.parse(readFileSync(new URL('./venues.json',import.meta.url)));
const venues = new Map(config.map(c => [c.id,{...c,api:makeVenue(c),markets:new Map(),status:'Загрузка'}]));
if (venues.size !== config.length) throw new Error('ID бирж должны быть уникальны');
mkdirSync('data',{recursive:true});
const db = new DatabaseSync('data/funding.sqlite');
db.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS points(venue TEXT,market TEXT,source TEXT,t INTEGER,rate REAL NOT NULL,
    PRIMARY KEY (venue,market,source,t)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS sync(venue TEXT,market TEXT,t INTEGER,PRIMARY KEY(venue,market)) WITHOUT ROWID;`);
const put = db.prepare('INSERT OR REPLACE INTO points VALUES(?,?,?,?,?)');
const read = db.prepare('SELECT t,rate FROM points WHERE venue=? AND market=? AND source=? AND t>? AND t<=? ORDER BY t');
const sync = db.prepare('SELECT t FROM sync WHERE venue=? AND market=?');
const synced = db.prepare('INSERT OR REPLACE INTO sync VALUES(?,?,?)');
const hourEnd = () => Math.floor(Date.now()/HOUR)*HOUR;
const fresh = (time,age) => Number.isFinite(time) && Date.now()-time <= age && time<=Date.now()+5000;
const shortError = e => String(e.message).split('\n')[0].slice(0,170);
const pairStats = new Map();
let statsHour = hourEnd();

function loop(fn,delay) {
  const run = async () => {
    try { await fn(); } catch(e) { console.error(shortError(e)); }
    setTimeout(run,delay).unref();
  };
  void run();
}

for (const v of venues.values()) {
  loop(async () => {
    try {
      const data = (await v.api.snapshot()).filter(m=>!v.exclude?.includes(m.symbol));
      const counts = new Map();
      for (const m of data) {
        const rule=v.instruments?.[m.symbol];
        m.units=rule?.units ?? 1;
        if (!(Number.isFinite(m.units) && m.units>0)) throw new Error('Некорректный множитель инструмента');
        m.symbol=rule?.asset ?? m.symbol;
        m.mark/=m.units;m.bid/=m.units;m.ask/=m.units;
        m.tradfi=rule?.tradfi ?? m.tradfi;
        counts.set(m.symbol,(counts.get(m.symbol)||0)+1);
      }
      const markets = new Map();
      for (const m of data) {
        if (counts.get(m.symbol)!==1 || !Number.isFinite(m.rate) || !fresh(m.time,90000)) continue;
        const old = v.markets.get(m.symbol);
        m.venue = v.id;
        m.source = v.api.source ?? (v.api.history ? 'settled' : 'observed');
        m.bookTop = m.bid>0 && m.ask>=m.bid ? {bids:[[m.bid]],asks:[[m.ask]],time:m.time} : old?.bookTop;
        markets.set(m.symbol,m);
        if (!v.api.history) {
          // One last observed estimate per UTC hour. Never pass it off as settlement history.
          put.run(v.id,String(m.key),m.source,Math.ceil(m.time/HOUR)*HOUR,m.rate);
        }
      }
      if (!markets.size) throw new Error('Нет свежих ставок с известным интервалом');
      v.markets=markets;
      v.status='OK';
    } catch (e) { v.status=shortError(e); }
  },v.api.refreshMs??20000);
}

const fx = new Map();
loop(async () => {
  const x = await json('https://api.kraken.com/0/public/Ticker?pair=USDCUSD,USDTUSD,USDGUSD');
  for (const [key,t] of Object.entries(x.result || {})) {
    fx.set(key.slice(0,4),{mid:(Number(t.a[0])+Number(t.b[0]))/2,time:Date.now()});
  }
},30000);

function fxFactor(quote,same) {
  if (same || quote==='USD') return 1;
  const row=fx.get(quote);
  return row && fresh(row.time,90000) ? row.mid : null;
}

function converted(b,k) {
  const levels = side => side.map(([p,q]) => [p*k,q]);
  return {time:b.time,bids:levels(b.bids),asks:levels(b.asks)};
}

function compatibleBooks(a,b,ab,bb,maxAge) {
  const same = a.quote===b.quote;
  const fa=fxFactor(a.quote,same), fb=fxFactor(b.quote,same);
  if (!ab || !bb || !fa || !fb || ![ab,bb].every(book => fresh(book.time,maxAge)) ||
      Math.abs(ab.time-bb.time)>Math.min(25000,maxAge)) return null;
  const books = {short:converted(ab,fa),long:converted(bb,fb),currency:same?a.quote:'USD'};
  return spread(books.short,books.long) ? books : null;
}

function groupMarkets() {
  const groups = new Map();
  for (const v of venues.values()) for (const m of v.markets.values()) {
    if (!groups.has(m.symbol)) groups.set(m.symbol,[]);
    groups.get(m.symbol).push(m);
  }
  return [...groups].filter(([,ms]) => ms.length>1);
}

const priority=['BTC','ETH','SOL','HYPE'];
const pendingHistory=new Map(), failures=new Map();
function ensureHistory(m) {
  const v=venues.get(m.venue), key=JSON.stringify([v.id,m.key]);
  if (!v.api.history || failures.get(key)>Date.now()) return;
  if (pendingHistory.has(key)) return pendingHistory.get(key);
  const sinceSync=sync.get(v.id,String(m.key))?.t;
  const end=hourEnd();
  if (sinceSync>=end) return;
  const since=Math.max(end-720*HOUR,sinceSync ? sinceSync-24*HOUR : 0);
  const p=(async () => {
    const points=await v.api.history(m,since,Date.now());
    db.exec('BEGIN');
    try {
      for (const [t,r] of points) if (t> end-720*HOUR && t<=end && Number.isFinite(r)) put.run(v.id,String(m.key),m.source,t,r);
      // Exchanges can publish the latest payment a few minutes late.
      if (points.length && Date.now()-end>5*60000) synced.run(v.id,String(m.key),end);
      else failures.set(key,Date.now()+5*60000);
      db.exec('COMMIT');
      pairStats.delete(m.symbol);
      v.historyError=null;
    } catch(e) {db.exec('ROLLBACK');throw e;}
  })().catch(e => {failures.set(key,Date.now()+120000);v.historyError=shortError(e);})
    .finally(() => pendingHistory.delete(key));
  pendingHistory.set(key,p);
  return p;
}

for (const v of venues.values()) {
  if (!v.api.history) continue;
  loop(async () => {
    const groups=groupMarkets().sort(([a],[b]) => {
      const rank=x => priority.includes(x)?priority.indexOf(x):priority.length;
      return rank(a)-rank(b)||a.localeCompare(b);
    });
    for (const [,ms] of groups) {
      const m=ms.find(x => x.venue===v.id);
      if (m && ensureHistory(m)) {await pendingHistory.get(JSON.stringify([v.id,m.key]));break;}
    }
  },1600);
}
loop(() => db.prepare('DELETE FROM points WHERE t<?').run(hourEnd()-31*24*HOUR),HOUR*12);

function series(m,days) {
  const end=hourEnd();
  return read.all(m.venue,String(m.key),m.source,end-days*24*HOUR,end).map(row=>[row.t,row.rate]);
}
function historyStats(a,b,days,seriesCache) {
  if (hourEnd()!==statsHour) {pairStats.clear();statsHour=hourEnd();}
  if (!pairStats.has(a.symbol)) pairStats.set(a.symbol,new Map());
  const cache=pairStats.get(a.symbol), key=JSON.stringify([a.venue,a.key,b.venue,b.key,days,a.fundingSpread,b.fundingSpread]);
  if (!cache.has(key)) {
    for (const m of [a,b]) if (!seriesCache.has(m)) seriesCache.set(m,new Map(series(m,days)));
    cache.set(key,pairHistory(seriesCache.get(a),seriesCache.get(b),days*24,a.fundingSpread,b.fundingSpread));
  }
  return cache.get(key);
}

function rows(days) {
  const pairs=[];
  for (const [symbol,ms] of groupMarkets()) {
    const tradfi=ms.some(m=>m.tradfi);
    const seriesCache=new Map();
    for (let i=0;i<ms.length;i++) for (const b of ms.slice(i+1)) {
      const a=ms[i];
      if (!comparable(a,b)) continue;
      const live=[a,b].every(m=>fresh(m.time,75000));
      if (!days && !live) continue;
      const history=historyStats(a,b,days||7,seriesCache);
      if (days && !history) continue;
      const forward=days?history.ab.typical:legRate(a.rate,'short',a.fundingSpread)-legRate(b.rate,'long',b.fundingSpread);
      const reverse=days?history.ba.typical:legRate(b.rate,'short',b.fundingSpread)-legRate(a.rate,'long',a.fundingSpread);
      const [s,l]=forward>=reverse?[a,b]:[b,a];
      const stats=forward>=reverse?history?.ab:history?.ba;
      const books=compatibleBooks(s,l,s.bookTop,l.bookTop,45000);
      pairs.push({symbol,tradfi,short:s.venue,long:l.venue,rank:Math.max(forward,reverse),mean:stats?.mean??null,
        held:stats?.held??null,count:stats?.count??0,cov:stats?.coverage??0,observed:[s,l].some(m=>m.source!=='settled'),
        spread:books?spread(books.short,books.long):null});
    }
  }
  return pairs;
}

const bookCache=new Map();
async function book(m) {
  const k=JSON.stringify([m.venue,m.key]),cached=bookCache.get(k);
  if (cached && fresh(cached.time,4000)) return cached.promise;
  const p=venues.get(m.venue).api.book(m).then(raw=>{
    const normalize=levels=>levels.map(([price,size])=>[price/m.units,size*m.units]);
    const b={time:raw.time,bids:normalize(raw.bids),asks:normalize(raw.asks)};
    const current=venues.get(m.venue).markets.get(m.symbol);
    if (current?.key===m.key) current.bookTop={time:b.time,bids:b.bids.slice(0,1),asks:b.asks.slice(0,1)};
    return b;
  });
  bookCache.set(k,{time:Date.now(),promise:p});
  return p;
}
loop(()=>{for(const [k,v] of bookCache) if (!fresh(v.time,60000)) bookCache.delete(k);},60000);

const hyperliquid = venues.get('hyperliquid');
const divergenceScan = createDivergenceScan(
  () => [...hyperliquid.markets.values()].filter(m=>fresh(m.time,90000)),
  (market,end,count) => hyperliquid.api.candles(market,end,count),
  (market,from,to) => hyperliquid.api.history(market,from,to));
const files = {'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],
  '/divergences':['divergences.html','text/html'],'/divergences.js':['divergences.js','text/javascript'],
  '/style.css':['style.css','text/css'],'/metrics.js':['metrics.js','text/javascript']};
const server=http.createServer(async (req,res)=>{
  const {pathname,searchParams:q}=new URL(req.url,'http://localhost');
  function send(status,data) {
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    res.end(JSON.stringify(data));
  }
  try {
    if (req.method!=='GET') return send(405,{error:'Только GET'});
    if (Object.hasOwn(files,pathname)) {
      const [file,type]=files[pathname],body=readFileSync(new URL(`./public/${file}`,import.meta.url));
      res.writeHead(200,{'Content-Type':type+'; charset=utf-8'});return res.end(body);
    }
    if (pathname==='/api/divergences' || pathname==='/api/divergence-pairs') {
      if (!hyperliquid?.api.candles) return send(503,{error:'Hyperliquid не настроен'});
      if (!hyperliquid.markets.size) return send(503,{error:'Ожидаем рынки Hyperliquid: '+hyperliquid.status});
      const {detail,economics,...universe} = await divergenceScan();
      if (pathname==='/api/divergence-pairs') return send(200,universe);
      const days = Number(q.get('days') ?? 30);
      if (![7,30,90].includes(days)) return send(400,{error:'Период графика: последние 30 или предыдущие 90 дней'});
      const scan = detail(q.get('pair') ?? 'SOL/ETH',days);
      if (!scan) return send(404,{error:'Нет полной истории для этой пары'});
      const s = hyperliquid.markets.get(scan.short), l = hyperliquid.markets.get(scan.long);
      const funding = fresh(s?.time,75000) && fresh(l?.time,75000) ? s.rate-l.rate : null;
      return send(200,{...scan,funding,results:await economics(scan.base,scan.quote,scan.events)});
    }
    const days=Number(q.get('days')||0);
    if (!WINDOW_DAYS.includes(days)) return send(400,{error:'Неизвестный период'});
    if (pathname==='/api/rows') return send(200,{pairs:rows(days),
      venues:[...venues.values()].map(v=>({id:v.id,name:v.name,markets:v.markets.size,status:v.status,historyError:v.historyError}))});
    const symbol=q.get('symbol'),s=venues.get(q.get('short'))?.markets.get(symbol),l=venues.get(q.get('long'))?.markets.get(symbol);
    if (!s || !l || s===l || !comparable(s,l)) return send(404,{error:'Нет сопоставимой связки'});
    if (pathname==='/api/history') {
      await Promise.all([ensureHistory(s),ensureHistory(l)]);
      const leg=(m,side)=>series(m,days||7).map(([t,r])=>[t,legRate(r,side,m.fundingSpread)]);
      return send(200,{short:leg(s,'short'),long:leg(l,'long'),sources:[s.source,l.source],
        errors:[s,l].map(m=>venues.get(m.venue).historyError).filter(Boolean)});
    }
    if (pathname==='/api/books') {
      const [sb,lb]=await Promise.all([book(s),book(l)]);
      const both=compatibleBooks(s,l,sb,lb,15000);
      if (!both) return send(503,{error:'Нет двух свежих стаканов или свежего курса валюты котировки'});
      return send(200,{...both,shortRate:fresh(s.time,75000)?legRate(s.rate,'short',s.fundingSpread):null,
        longRate:fresh(l.time,75000)?legRate(l.rate,'long',l.fundingSpread):null});
    }
    if (pathname==='/api/top') {
      // Only request missing/stale top quotes for visible rows (e.g. Hyperliquid).
      await Promise.all([s,l].map(m=>!m.bookTop || !fresh(m.bookTop.time,25000)?book(m):null));
      const both=compatibleBooks(s,l,s.bookTop,l.bookTop,45000);
      return send(200,both?spread(both.short,both.long):null);
    }
    send(404,{error:'Не найдено'});
  } catch(e) {send(502,{error:shortError(e)});}
});
const host=process.env.HOST||'127.0.0.1';
server.listen(Number(process.env.PORT||8787),host,()=>console.log(`http://${host}:${server.address().port}`));
