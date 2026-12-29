export const HOUR = 3600000;
export const APR = 24 * 365 * 100;
export const WINDOW_DAYS = [0,1,4,7,30];

// Configured assets are compared only inside the supported USD quote family.
// Guard against symbol collisions and unmapped contract multipliers.
export function comparable(a,b) {
  const usd = ['USD','USDT','USDC','USDG'];
  return a.symbol===b.symbol && (a.quote===b.quote || (usd.includes(a.quote)&&usd.includes(b.quote))) &&
    [a.mark,b.mark].every(x=>Number.isFinite(x) && x>0) && Math.max(a.mark,b.mark)/Math.min(a.mark,b.mark)<=1.2;
}

export function hourly(events) {
  const points = [];
  for (const {end, hours, rate} of events) {
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 || !Number.isFinite(rate)) continue;
    const bucket = Math.round(end / HOUR) * HOUR;
    if (!Number.isFinite(end) || Math.abs(end - bucket) > 60000) continue;
    for (let i = hours - 1; i >= 0; i--) points.push([bucket - i * HOUR, rate / hours]);
  }
  return points;
}

export function summarize(values, expected) {
  if (!values.length) return null;
  const mean = xs => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const sorted = [...values].sort((a,b) => a-b);
  const middle = Math.floor(values.length / 2);
  const median = (sorted[middle] + sorted[Math.floor((values.length-1)/2)]) / 2;
  const keep = values.length - Math.floor(values.length * .05);
  const typical = mean(sorted.sort((a,b) => Math.abs(a-median)-Math.abs(b-median)).slice(0,keep));
  return {typical, mean:mean(values), held:values.filter(x => x > 0).length/expected,
    reverseHeld:values.filter(x => x < 0).length/expected,
    count:values.length, coverage:values.length/expected};
}

// Short receipts are discounted, long payments are increased. This applies
// to signed rates too: when funding flips, the payer/receiver roles flip.
export function legRate(rate,side,fee=0) {
  const cost=Math.abs(rate)*fee;
  return side==='short' ? rate-cost : rate+cost;
}

export function pairHistory(left,right,expected,leftFee=0,rightFee=0) {
  const forward=[], reverse=[];
  for (const [t,a] of left) {
    const b=right.get(t);
    if (!Number.isFinite(b)) continue;
    const cost=Math.abs(a)*leftFee+Math.abs(b)*rightFee;
    forward.push(a-b-cost);
    if (leftFee || rightFee) reverse.push(b-a-cost);
  }
  const ab=summarize(forward,expected);
  if (!ab) return null;
  const ba=reverse.length ? summarize(reverse,expected) : {...ab,typical:-ab.typical,mean:-ab.mean,held:ab.reverseHeld};
  return {ab,ba};
}

export function spread(short,long) {
  const bid = short.bids[0]?.[0], ask = long.asks[0]?.[0];
  const cover = short.asks[0]?.[0], sell = long.bids[0]?.[0];
  if (![bid,ask,cover,sell].every(x => Number.isFinite(x) && x > 0) || bid > cover || sell > ask) return null;
  return {entry:(bid-ask)/ask, exit:(sell-cover)/ask};
}

function cost(levels, quantity) {
  let left = quantity, total = 0;
  for (const [price,size] of levels) {
    if (!(price > 0 && size > 0)) continue;
    const take = Math.min(left,size);
    left -= take;
    total += take*price;
    if (left <= quantity*1e-12) return total;
  }
  return null;
}

export function calculate(short,long,quantity,shortFee,longFee,shortRate,longRate) {
  if (!(quantity > 0) || ![quantity,shortFee,longFee].every(Number.isFinite) || Math.min(shortFee,longFee)<0) return null;
  const [openShort,closeShort,openLong,closeLong] =
    [short.bids,short.asks,long.asks,long.bids].map(levels => cost(levels,quantity));
  if ([openShort,closeShort,openLong,closeLong].includes(null)) return null;
  const fees = (openShort+closeShort)*shortFee + (openLong+closeLong)*longFee;
  const pnl = openShort-openLong+closeLong-closeShort-fees;
  const funding = Number.isFinite(shortRate) && Number.isFinite(longRate)
    ? openShort*shortRate-openLong*longRate : null;
  return {entryLong:openLong/quantity,entryShort:openShort/quantity,closeShort:closeShort/quantity,
    closeLong:closeLong/quantity,fees,pnl,hours:pnl>=0 ? 0 : funding>0 ? -pnl/funding : null};
}
