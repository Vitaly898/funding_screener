import {HOUR} from '../public/metrics.js';

const HOURS = 7 * 24;
const RECENT = 30 * 24, PRIOR = 90 * 24;
const REQUIRED = HOURS + PRIOR + RECENT;
export const MIN_VOLUME = 1_500_000;
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

// Require the same complete UTC grid for every leg. The final close is
// the observation being scored; all earlier closes form the baseline.
function hourlyData(candles, end, count, units) {
  const first = end - count * HOUR;
  const logs = new Float64Array(count).fill(NaN), turnover = new Float64Array(count), opens=new Float64Array(count);
  for (const [t,open,high,low,close,volume] of candles) {
    if (t<first || t>=end) continue;
    const i = (t-first)/HOUR;
    if (!Number.isInteger(i) || !Number.isNaN(logs[i])) throw new Error('Сдвиг или дубль часовой свечи');
    const p = Number(close);
    if (![+open,+high,+low,p].every(v=>Number.isFinite(v)&&v>0) || volume==null ||
        !Number.isFinite(+volume) || +volume<0) throw new Error('Нет цены или объёма свечи');
    logs[i] = Math.log(p/units);
    opens[i] = +open/units;
    // HL candleSnapshot supplies base volume, not historical quote turnover.
    turnover[i] = +volume * ((+high + +low + p)/3);
  }
  if (logs.includes(NaN)) throw new Error('Неполная история часовых свечей');
  return {logs,turnover,opens};
}

function centeredReturns(logs) {
  const returns = logs.slice(1).map((value, i) => value - logs[i]);
  const average = mean(returns);
  return returns.map(value => value - average);
}

function pairStats(left, right, end, base, quote) {
  const spread = left.map((value, i) => value - right[i]);
  const current = spread.at(-1), baseline = spread.slice(0, -1);
  const average = mean(baseline);
  const sigma = Math.sqrt(mean(baseline.map(value => (value - average) ** 2)));
  const delta = current - average;
  const a = centeredReturns(left), b = centeredReturns(right);
  const covariance = mean(a.map((value, i) => value * b[i]));
  const scale = Math.sqrt(mean(a.map(x => x*x)) * mean(b.map(x => x*x)));
  const z = sigma > 1e-12 ? delta / sigma : null;
  return {
    end, z, deviation:Math.expm1(delta), mean:Math.exp(average),
    lower:Math.exp(average - 2*sigma), upper:Math.exp(average + 2*sigma),
    correlation:scale > 0 ? Math.max(-1, Math.min(1, covariance / scale)) : null,
    base, quote, long:!z ? null : z > 0 ? quote : base, short:!z ? null : z > 0 ? base : quote,
  };
}

const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a,b) => a-b), mid = Math.floor(sorted.length/2);
  return (sorted[mid] + sorted[Math.floor((sorted.length-1)/2)])/2;
};

// Each excursion has its own frozen target. Count one crossing, not every
// hour outside the band; a timeout counts against the convergence rate.
export function excursions(spread, end) {
  const events = [];
  let active, previousSide;
  let origin, sum, squares;
  for (let i=HOURS; i<spread.length; i++) {
    // Rebase once a week to bound floating point drift in the rolling moments.
    if (i%HOURS===0) {
      origin=spread[i-HOURS]; sum=0; squares=0;
      for (let j=i-HOURS; j<i; j++) {
        const x=spread[j]-origin; sum+=x; squares+=x*x;
      }
    } else {
      const old=spread[i-HOURS-1]-origin, added=spread[i-1]-origin;
      sum+=added-old; squares+=added*added-old*old;
    }
    const time = end - (spread.length-1-i)*HOUR;
    const avg=sum/HOURS, center=origin+avg;
    const sigma=Math.sqrt(Math.max(0,squares/HOURS-avg*avg));
    const delta = spread[i]-center;
    const signedGap = Math.expm1(delta);
    const side = Math.abs(signedGap)>=0.01 && Math.abs(delta)>=2*sigma ? Math.sign(delta) : 0;
    if (active) {
      const gap = spread[i]-active.center;
      const age = (time-active.start)/HOUR;
      active.peak = Math.max(active.peak, active.side * Math.expm1(gap));
      if (active.side*gap<=0 || age>=72) {
        active.status = active.side*gap<=0 ? 'returned' : 'timeout';
        active.hours = age;
        active = null;
      }
    } else if (side && previousSide !== undefined && side !== previousSide) {
      active = {start:time, center, side, peak:Math.abs(signedGap), status:'open'};
      events.push(active);
    }
    previousSide = side;
  }
  return {events,...summary(events)};
}

function summary(events) {
  const returned = events.filter(event => event.status==='returned');
  const expired = events.filter(event => event.status==='timeout').length;
  const finished = returned.length+expired;
  return {count:events.length, returned:returned.length, expired, open:events.at(-1)?.status==='open',
    fraction:finished ? returned.length/finished : null, amplitude:median(returned.map(e=>e.peak)),
    hours:median(returned.map(e=>e.hours))};
}

export function medianVolume(turnover, end=turnover.length) {
  const daily=[];
  for (let i=end-RECENT;i<end;i+=24) daily.push(turnover.subarray(i,i+24).reduce((a,b)=>a+b,0));
  return median(daily);
}

export function comparePairs(a,b) {
  return b.returned-a.returned || (b.fraction??0)-(a.fraction??0) || (b.amplitude??0)-(a.amplitude??0)
    || a.base.localeCompare(b.base) || a.quote.localeCompare(b.quote);
}

// Equal $1000 legs, next candle opens, signed funding at each held close.
// Never substitute zero for a missing funding observation.
export function tradeResults(events,left,right,ratesA,ratesB,end) {
  const first=end-left.logs.length*HOUR, slip=.0002, fee=.0005;
  const results=[], byStart={};
  let worstDip=0;
  for(const event of events){
    const entry=(event.start-first)/HOUR;
    if(entry===left.logs.length)continue; // signal on the newest close
    const exit=event.status==='open'?left.logs.length:entry+event.hours;
    const side=event.side, a=left.opens[entry]*(1-side*slip), b=right.opens[entry]*(1+side*slip);
    const qa=-side*1000/a, qb=side*1000/b;
    let funding=0;
    function net(pa,pb){
      const xa=pa*(1+side*slip), xb=pb*(1-side*slip);
      return qa*(xa-a)+qb*(xb-b)+funding-fee*(2000+Math.abs(qa)*xa+Math.abs(qb)*xb);
    }
    worstDip=Math.min(worstDip,net(left.opens[entry],right.opens[entry]));
    for(let i=entry;i<exit;i++){
      const time=first+(i+1)*HOUR, ra=ratesA.get(time), rb=ratesB.get(time);
      if(!Number.isFinite(ra)||!Number.isFinite(rb))return null;
      const pa=Math.exp(left.logs[i]),pb=Math.exp(right.logs[i]);
      funding-=qa*pa*ra+qb*pb*rb;
      worstDip=Math.min(worstDip,net(pa,pb));
    }
    if(event.status!=='open'){
      const value=net(left.opens[exit]??Math.exp(left.logs[exit-1]),right.opens[exit]??Math.exp(right.logs[exit-1]));
      results.push(value);
      byStart[event.start]=value;
      worstDip=Math.min(worstDip,value);
    }else{
      byStart[event.start]=net(Math.exp(left.logs[exit-1]),Math.exp(right.logs[exit-1]));
    }
  }
  const net=results.reduce((a,b)=>a+b,0);
  return {net,withoutBest:results.length?net-Math.max(...results):null,worst:results.length?Math.min(...results):null,marginDip:worstDip/(2000/3),byStart};
}

export function createDivergenceScan(getMarkets, getCandles, getFunding) {
  let cached;
  const cache = new Map();
  const rateCache=new Map();
  async function rates(market,end){
    const old=rateCache.get(market.key);
    if(old?.end===end && old.retryAt>Date.now())return old.promise;
    const first=end-(PRIOR+RECENT)*HOUR, row={end,retryAt:Infinity};
    row.promise=(async()=>{
      const from=old?.complete?Math.max(first,Math.min(end-HOUR,old.end)):first;
      const data=new Map(old?.complete?[...old.complete].filter(([t])=>t>first):[]);
      for(const [t,r] of await getFunding(market,from,end+60000))if(t>first&&t<=end&&Number.isFinite(r))data.set(t,r);
      if(data.size===PRIOR+RECENT)row.complete=data;
      else row.retryAt=Date.now()+300000;
      return data;
    })().catch(()=>{row.retryAt=Date.now()+300000;return new Map();});
    rateCache.set(market.key,row);
    return row.promise;
  }
  async function load(market,end) {
    const old=cache.get(market.key), units=market.units??1;
    if (old?.end===end && old.units===units) return old;
    const elapsed=old ? (end-old.end)/HOUR : Infinity;
    const reuse=old?.logs && old.units===units && elapsed>0 && elapsed<old.logs.length;
    const count=reuse ? elapsed : RECENT;
    async function read(until,length) {
      const bars=await getCandles(market,until,length);
      return hourlyData(bars,until,length,units);
    }
    function join(left,right,drop=0) {
      const result={};
      for (const k of ['logs','turnover','opens']) {
        const keep=left[k].subarray(drop);
        result[k]=new Float64Array(keep.length+right[k].length);
        result[k].set(keep); result[k].set(right[k],keep.length);
      }
      return result;
    }
    let data=await read(end,count);
    if (reuse) data=join(old,data,count);
    // On cold start, skip the expensive 97-day prefix for illiquid markets.
    if (data.logs.length<REQUIRED && medianVolume(data.turnover)>=MIN_VOLUME) {
      const prefix=await read(end-data.logs.length*HOUR,REQUIRED-data.logs.length);
      data=join(prefix,data);
    }
    const row={...data,end,units};
    cache.set(market.key,row);
    return row;
  }
  async function scan(end) {
    const contracts = [...getMarkets()].filter(m => !m.tradfi);
    if (!contracts.length) throw new Error('Нет свежего списка контрактов Hyperliquid');
    const keys=new Set(contracts.map(m=>m.key));
    for (const key of cache.keys()) if (!keys.has(key)) cache.delete(key);
    for (const key of rateCache.keys()) if (!keys.has(key)) rateCache.delete(key);
    const contractsBySymbol=new Map(contracts.map(m=>[m.symbol,m]));
    const symbols = contracts.map(m=>m.symbol).sort((a,b)=>b.localeCompare(a));
    const markets = new Map(), skipped = [], volumeBySymbol={};
    for (let i=0; i<contracts.length; i+=4) {
      await Promise.all(contracts.slice(i,i+4).map(async market => {
        try {
          const row=await load(market,end);
          const volume=medianVolume(row.turnover);
          if (volume<MIN_VOLUME) return;
          volumeBySymbol[market.symbol]=volume;
          markets.set(market.symbol,row.logs);
        } catch (error) {
          skipped.push(`${market.symbol}: ${error.message}`);
        }
      }));
    }
    const pairs = [], byPair = new Map(), cutoff=end-RECENT*HOUR, shortlist=[];
    let missingFunding=0;
    async function economics(base,quote,events){
      if(!getFunding)return null;
      const a=contractsBySymbol.get(base),b=contractsBySymbol.get(quote);
      const [ra,rb]=await Promise.all([rates(a,end),rates(b,end)]);
      return tradeResults(events,cacheRows.get(base),cacheRows.get(quote),ra,rb,end);
    }
    const cacheRows=new Map([...markets.keys()].map(s=>[s,cache.get(contractsBySymbol.get(s).key)]));
    for (const [i,base] of symbols.entries()) for (const quote of symbols.slice(i+1)) {
      const left = markets.get(base), right = markets.get(quote);
      if (!left || !right) continue;
      const {events} = excursions(left.map((value,j)=>value-right[j]),end);
      const stats = pairStats(left.slice(-HOURS-1),right.slice(-HOURS-1),end,base,quote);
      const recent=events.filter(e=>e.start>cutoff), prior=events.filter(e=>e.start<=cutoff);
      const row={base,quote,...summary(recent),previous:summary(prior),deviation:stats.deviation,z:stats.z};
      pairs.push(row);
      if(getFunding && row.returned+row.expired>=5 && row.fraction>=.6 &&
          row.previous.returned+row.previous.expired>=12 && row.previous.fraction>=.6){
        const month=await economics(base,quote,recent), old=await economics(base,quote,prior);
        if(!month||!old)missingFunding++;
        else if(month.withoutBest>0 && old.withoutBest>0)shortlist.push({...row,net:month.net,previousNet:old.net});
      }
      byPair.set(`${base}/${quote}`,stats);
    }
    pairs.sort(comparePairs);
    // Generate the chart only for the selected pair, from the same closes used
    // to detect its episodes. Keep the 168-hour warmup out of the scan window.
    function detail(pair,days=7) {
      const stats = byPair.get(pair);
      if (!stats) return null;
      const left = markets.get(stats.base), right = markets.get(stats.quote);
      const spread = left.map((p,i)=>p-right[i]);
      const previous=days===90, stop=spread.length-(previous?RECENT:0);
      const count = previous ? PRIOR : days===30 ? RECENT : HOURS+1;
      const history = [], bands = [];
      for (let i=stop-count; i<stop; i++) {
        const baseline = spread.slice(i-HOURS,i), center = mean(baseline);
        const sigma = Math.sqrt(mean(baseline.map(value=>(value-center)**2)));
        history.push([end-(spread.length-1-i)*HOUR,Math.exp(spread[i])]);
        bands.push([Math.exp(center),Math.exp(center-2*sigma),Math.exp(center+2*sigma)]);
      }
      const {events}=excursions(spread,end);
      return {...stats,history,bands,events:events.filter(e=>previous ? e.start<=cutoff : e.start>cutoff)};
    }
    shortlist.sort(comparePairs);
    return {end,pairs,detail,economics,shortlist,missingFunding,skipped,volumeBySymbol,markets:markets.size,total:symbols.length};
  }
  return function load() {
    const now = Date.now(), end = Math.floor(now / HOUR) * HOUR;
    if (!cached || cached.end !== end || now >= cached.retryAt) {
      const entry = {end, retryAt:Infinity};
      entry.promise = scan(end).then(data => {
        if (data.skipped.length||data.missingFunding) entry.retryAt = Date.now()+300000;
        return data;
      }).catch(error => {
        entry.retryAt = Date.now() + 15000;
        throw error;
      });
      cached = entry;
    }
    return cached.promise;
  };
}
