import {HOUR} from '../public/metrics.js';

const HOURS = 7 * 24;
const SCAN_HOURS = 30 * 24;
const TOP_CONTRACTS = 50;
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

// Require the same complete UTC grid for every leg. The final close is
// the observation being scored; all earlier closes form the baseline.
function logCloses(candles, end, count) {
  const first = end - count * HOUR;
  const closes = new Map(candles.map(row => [row[0], Number(row[4])]));
  const logs = [];
  for (let t = first; t < end; t += HOUR) {
    const price = closes.get(t);
    if (!Number.isFinite(price) || price <= 0) throw new Error('Неполная история часовых свечей');
    logs.push(Math.log(price));
  }
  return logs;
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
  for (let i=HOURS; i<spread.length; i++) {
    const time = end - (spread.length-1-i)*HOUR;
    const baseline = spread.slice(i-HOURS,i), center = mean(baseline);
    const sigma = Math.sqrt(mean(baseline.map(value => (value-center)**2)));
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
  const returned = events.filter(event => event.status==='returned');
  const expired = events.filter(event => event.status==='timeout').length;
  const finished = returned.length+expired;
  return {events, count:events.length, returned:returned.length, expired, open:Boolean(active),
    fraction:finished ? returned.length/finished : null, amplitude:median(returned.map(e=>e.peak)),
    hours:median(returned.map(e=>e.hours))};
}

export function createDivergenceScan(getMarkets, getCandles) {
  let cached, candleWindow;
  async function scan(end) {
    const contracts = [...getMarkets()].filter(m => !m.tradfi && Number.isFinite(m.volume24h) && m.volume24h>0)
      .sort((a,b) => b.volume24h-a.volume24h || a.symbol.localeCompare(b.symbol)).slice(0,TOP_CONTRACTS);
    // Keep A/B orientation stable even if the volume ranking changes.
    const symbols = contracts.map(m=>m.symbol).sort((a,b)=>b.localeCompare(a));
    // On partial retries fetch only the missing markets for this hour.
    if (candleWindow?.end!==end) candleWindow = {end, prices:new Map()};
    const prices = candleWindow.prices;
    const markets = new Map(), skipped = [];
    const volumeBySymbol = Object.fromEntries(contracts.map(m=>[m.symbol,m.volume24h]));
    for (let i=0; i<contracts.length; i+=4) {
      await Promise.all(contracts.slice(i,i+4).map(async market => {
        try {
          if (!prices.has(market.key)) {
            const limit = HOURS+SCAN_HOURS;
            const candles = await getCandles(market,end,limit);
            prices.set(market.key,logCloses(candles,end,limit));
          }
          const adjustment = Math.log(market.units ?? 1);
          markets.set(market.symbol,prices.get(market.key).map(price => price-adjustment));
        } catch (error) {
          skipped.push(`${market.symbol}: ${error.message}`);
        }
      }));
    }
    if (markets.size<2) throw new Error(skipped.join(' · ') || 'Недостаточно рынков');
    const pairs = [], byPair = new Map();
    for (const [i,base] of symbols.entries()) for (const quote of symbols.slice(i+1)) {
      const left = markets.get(base), right = markets.get(quote);
      if (!left || !right) continue;
      const {events,...summary} = excursions(left.map((value,j)=>value-right[j]),end);
      const stats = pairStats(left.slice(-HOURS-1),right.slice(-HOURS-1),end,base,quote);
      pairs.push({base,quote,...summary,deviation:stats.deviation,z:stats.z});
      byPair.set(`${base}/${quote}`,{...stats,events});
    }
    pairs.sort((a,b)=>b.returned-a.returned || (b.fraction??0)-(a.fraction??0) || (b.amplitude??0)-(a.amplitude??0));
    // Generate the chart only for the selected pair, from the same closes used
    // to detect its episodes. Keep the 168-hour warmup out of the scan window.
    function detail(pair,days=7) {
      const stats = byPair.get(pair);
      if (!stats) return null;
      const left = markets.get(stats.base), right = markets.get(stats.quote);
      const spread = left.map((p,i)=>p-right[i]);
      const count = days===30 ? SCAN_HOURS : HOURS+1;
      const history = [], bands = [];
      for (let i=spread.length-count; i<spread.length; i++) {
        const baseline = spread.slice(i-HOURS,i), center = mean(baseline);
        const sigma = Math.sqrt(mean(baseline.map(value=>(value-center)**2)));
        history.push([end-(spread.length-1-i)*HOUR,Math.exp(spread[i])]);
        bands.push([Math.exp(center),Math.exp(center-2*sigma),Math.exp(center+2*sigma)]);
      }
      return {...stats,history,bands};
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
