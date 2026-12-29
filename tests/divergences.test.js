import test from 'node:test';
import assert from 'node:assert/strict';
import {createDivergenceScan,excursions} from '../adapters/divergences.js';
import {HOUR} from '../public/metrics.js';

const markets = symbols => symbols.map((symbol,i)=>({symbol,key:`${symbol}/USDC:USDC`,volume24h:i+1}));

function candles({symbol}, end, limit, shock) {
  return Array.from({length:limit}, (_, i) => {
    const eth = 3000 * Math.exp(Math.sin(i)*0.05);
    const logRatio = -3 + (i===limit-1 ? shock : (i%2 ? 0.01 : -0.01));
    const close = symbol==='ETH' ? eth : eth*Math.exp(logRatio);
    return [end-(limit-i)*HOUR, 0, 0, 0, String(close)];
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
    assert.equal(requests, 3);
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
  await assert.rejects(scan(), /Неполная история/);
});

test('selects the top 50 by turnover before downloading candles and does not backfill missing markets', async () => {
  const universe = markets(Array.from({length:53},(_,i)=>`Coin${i}`));
  universe.push({symbol:'TradFi',volume24h:1000,tradfi:true});
  const requested = [];
  const scan = createDivergenceScan(() => universe, (market,end,count) => {
    requested.push(market.symbol);
    if (market.symbol==='Coin52') return [];
    return candles(market,end,count,0);
  });
  const result = await scan();
  assert.deepEqual(requested,[...universe.slice(3,53)].reverse().map(m=>m.symbol));
  assert.equal(result.total,50);
  assert.equal(result.markets,49);
  assert.equal(result.pairs.length,49*48/2);
  assert.equal(result.volumeBySymbol.Coin3,4);
  assert.match(result.skipped[0],/^Coin52:/);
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
