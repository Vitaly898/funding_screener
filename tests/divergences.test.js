import test from 'node:test';
import assert from 'node:assert/strict';
import {createDivergenceScan,excursions,tradeResults} from '../adapters/divergences.js';
import {HOUR} from '../public/metrics.js';

const markets = symbols => symbols.map((symbol,i)=>({symbol,key:`${symbol}/USDC:USDC`,volume24h:i+1}));

test('model charges both executions and uses signed funding only for held hours',()=>{
  const leg={opens:[100,100,100],logs:Array(3).fill(Math.log(100))};
  const trade={start:HOUR,side:1,status:'returned',hours:1};
  const paid=new Map([[2*HOUR,.001]]), zero=new Map([[2*HOUR,0]]);
  const model=(events,a,b)=>tradeResults(events,leg,leg,a,b,3*HOUR);
  const without=model([trade],zero,zero);
  assert.ok(Math.abs(without.net+2.8)<.001);
  assert.ok(Math.abs(model([trade],paid,zero).net-without.net-1/.9998)<1e-8);
  assert.ok(Math.abs(model([trade],zero,paid).net-without.net+1/1.0002)<1e-8);
  assert.equal(model([trade],new Map(),zero),null);
  const pending=model([{start:2*HOUR,side:1,status:'open'}],new Map([[3*HOUR,0]]),new Map([[3*HOUR,0]]));
  assert.equal(pending.net,0);
  assert.equal(pending.withoutBest,null);
  assert.ok(pending.byStart[2*HOUR]<0 && pending.marginDip<0);
});

function candles({symbol}, end, limit, shock) {
  return Array.from({length:limit}, (_, i) => {
    const eth = 3000 * Math.exp(Math.sin(i)*0.05);
    const logRatio = -3 + (i===limit-1 ? shock : (i%2 ? 0.01 : -0.01));
    const close = symbol==='ETH' ? eth : eth*Math.exp(logRatio);
    return [end-(limit-i)*HOUR, close, close, close, String(close), 150_000/close];
  });
}

test('scores the last closed SOL/ETH ratio against prior hours and reuses the scan', async () => {
  for (const shock of [-0.03, 0.03]) {
    let requests = 0;
    const scan = createDivergenceScan(() => markets(['SOL','ETH','BTC']), (market,end,count) => {
      requests++;
      return candles(market,end,count,shock);
    });
    const [universe] = await Promise.all([scan(), scan()]);
    const data = universe.detail('SOL/ETH');
    assert.equal(requests, 6);
    assert.equal(universe.pairs.length, 3);
    assert.equal(data.history.length, 169);
    assert.equal(data.history.at(-1)[0], data.end);
    assert.ok(Math.abs(data.z - shock/0.01) < 1e-10);
    assert.ok(Math.abs(data.mean - Math.exp(-3)) < 1e-10);
    assert.ok(Math.abs(data.upper - Math.exp(-2.98)) < 1e-10);
    assert.equal(data.long, shock < 0 ? 'SOL' : 'ETH');
    assert.equal(data.short, shock < 0 ? 'ETH' : 'SOL');
    assert.ok(data.correlation > 0 && data.correlation <= 1);
    const month = universe.detail('SOL/ETH',30);
    assert.equal(month.history.length,720);
    assert.deepEqual(month.history.slice(-169),data.history);
    assert.deepEqual(month.bands.at(-1),[data.mean,data.lower,data.upper]);
    for (const e of month.events) {
      const i = (e.start-month.history[0][0])/HOUR;
      assert.equal(month.history[i][0],e.start);
      assert.equal(month.bands[i][0],Math.exp(e.center));
      if (e.status!=='open') assert.equal(month.history[i+e.hours][0],e.start+e.hours*HOUR);
    }
  }
});

test('rejects a shifted or incomplete candle history instead of pairing by index', async () => {
  const scan = createDivergenceScan(() => markets(['SOL','ETH']), (market,end,count) => {
    const bars = candles(market,end,count,0);
    if (market.symbol==='SOL') bars[1][0] += HOUR;
    return bars;
  });
  const result=await scan();
  assert.equal(result.pairs.length,0);
  assert.match(result.skipped[0],/^SOL:/);
});

test('requires 127 days on both legs, no top-50 cap, inclusive median 30-day turnover', async () => {
  const universe = markets(Array.from({length:53},(_,i)=>`Coin${i}`));
  universe.push({symbol:'TradFi',volume24h:1000,tradfi:true});
  const requested = [];
  const scan = createDivergenceScan(() => universe, (market,end,count) => {
    requested.push(market.symbol);
    assert.ok([30*24,97*24].includes(count));
    const bars=candles(market,end,count,0).map(([time])=>[time,1,1,1,1,62500]);
    if (market.symbol==='Coin52' && count===97*24) bars.splice(120,1); // gap in warmup
    if (market.symbol==='Coin51') {
      for (const b of bars) b[5]=20;
      bars.at(-1)[5]=1e10; // one large day must not pass the median
    }
    return bars;
  });
  const result = await scan();
  assert.equal(new Set(requested).size,53);
  assert.equal(requested.filter(s=>s==='Coin51').length,1);
  assert.equal(result.total,53);
  assert.equal(result.markets,51);
  assert.equal(result.pairs.length,51*50/2);
  assert.equal(result.volumeBySymbol.Coin3,1500000);
  assert.match(result.skipped[0],/^Coin52:/);
});

test('a signal at the boundary belongs to prior 90 days even when its exit falls in recent 30', async () => {
  const lastPrior=Math.floor(Date.now()/HOUR)*HOUR-720*HOUR;
  const scan=createDivergenceScan(()=>markets(['SOL','ETH']), (m,end,n)=>
    candles(m,end,n,0).map(([t])=>{
      const price=m.symbol==='SOL' && [lastPrior,lastPrior+5*HOUR].includes(t+HOUR)?2:1;
      return [t,price,price,price,price,100000];
    }));
  const u=await scan(),p=u.pairs[0],old=u.detail('SOL/ETH',90),recent=u.detail('SOL/ETH',30);
  assert.equal(old.history.length,2160);
  assert.equal(old.history.at(-1)[0]+HOUR,recent.history[0][0]);
  assert.equal(p.previous.returned,1);
  assert.equal(p.returned,1);
  assert.equal(old.events[0].start,old.history.at(-1)[0]);
  assert.equal(old.events[0].hours,1);
  assert.equal(recent.events[0].start,old.events[0].start+5*HOUR);
});

test('one continuous move counts once; fixed target, timeout and pending are distinct', () => {
  const baseline = Array(169).fill(0);
  const roundTrip = excursions([...baseline,0.03,0.06,0.02,0],1000*HOUR);
  assert.equal(roundTrip.count,1);
  assert.equal(roundTrip.returned,1);
  assert.equal(roundTrip.hours,3);
  assert.equal(roundTrip.amplitude,Math.expm1(0.06));
  const timedOut = excursions([...baseline,...Array(80).fill(0.05)],1000*HOUR);
  assert.equal(timedOut.count,1);
  assert.equal(timedOut.fraction,0);
  assert.equal(timedOut.expired,1);
  const pending = excursions([...baseline,-0.05],1000*HOUR);
  assert.equal(pending.open,true);
  assert.equal(pending.fraction,null);
});

test('a new hour extends complete histories without dropping the earlier 90-day window', async t => {
  const firstEnd=Math.floor(Date.now()/HOUR)*HOUR;
  let now=firstEnd;
  t.mock.method(Date,'now',()=>now);
  const lengths=[];
  const scan=createDivergenceScan(()=>markets(['SOL','ETH']), (_,end,n)=>{
    lengths.push(n);
    return Array.from({length:n},(_,i)=>[end-(n-i)*HOUR,1,1,1,1,62500]);
  });
  const first=await scan();
  now+=HOUR;
  const second=await scan();
  assert.deepEqual(lengths.sort((a,b)=>a-b),[1,1,720,720,2328,2328]);
  assert.equal(second.detail('SOL/ETH',90).history[0][0],first.detail('SOL/ETH',90).history[1][0]);
  assert.equal(second.volumeBySymbol.SOL,1500000);
});
