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
  const logs = new Float64Array(count).fill(NaN), turnover = new Float64Array(count);
  for (const [t,,high,low,close,volume] of candles) {
    if (t<first || t>=end) continue;
    const i = (t-first)/HOUR;
    if (!Number.isInteger(i) || !Number.isNaN(logs[i])) throw new Error('Сдвиг или дубль часовой свечи');
    const p = Number(close);
    if (![+high,+low,p].every(v=>Number.isFinite(v)&&v>0) || volume==null ||
        !Number.isFinite(+volume) || +volume<0) throw new Error('Нет цены или объёма свечи');
    logs[i] = Math.log(p/units);
    // HL candleSnapshot supplies base volume, not historical quote turnover.
    turnover[i] = +volume * ((+high + +low + p)/3);
  }
  if (logs.includes(NaN)) throw new Error('Неполная история часовых свечей');
  return {logs,turnover};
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

export function createDivergenceScan(getMarkets, getCandles) {
  let cached;
  const cache = new Map();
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
      for (const k of ['logs','turnover']) {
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
    const pairs = [], byPair = new Map(), cutoff=end-RECENT*HOUR;
    for (const [i,base] of symbols.entries()) for (const quote of symbols.slice(i+1)) {
      const left = markets.get(base), right = markets.get(quote);
      if (!left || !right) continue;
      const {events} = excursions(left.map((value,j)=>value-right[j]),end);
      const stats = pairStats(left.slice(-HOURS-1),right.slice(-HOURS-1),end,base,quote);
      pairs.push({base,quote,...summary(events.filter(e=>e.start>cutoff)),
        previous:summary(events.filter(e=>e.start<=cutoff)),deviation:stats.deviation,z:stats.z});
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
    return {end,pairs,detail,skipped,volumeBySymbol,markets:markets.size,total:symbols.length};
  }
  return function load() {
    const now = Date.now(), end = Math.floor(now / HOUR) * HOUR;
    if (!cached || cached.end !== end || now >= cached.retryAt) {
      const entry = {end, retryAt:Infinity};
      entry.promise = scan(end).then(data => {
        if (data.skipped.length) entry.retryAt = Date.now()+300000;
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
