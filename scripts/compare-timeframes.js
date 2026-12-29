// node scripts/compare-timeframes.js [UNI/TAO SOL/ETH ...]
// END_UTC may pin an hourly cutoff inside Hyperliquid's candle retention.
import {readFileSync} from 'node:fs';
import {makeVenue} from '../venues.js';
import {HOUR} from '../public/metrics.js';

const STEP = HOUR/4, WEEK = 168, DAYS = 30;
const NOTIONAL = 1000, FEE = 0.0005, SLIP = 0.0002;
const end = process.env.END_UTC ? Date.parse(process.env.END_UTC) : Math.floor((Date.now()-60000)/HOUR)*HOUR;
if (!Number.isFinite(end) || end%HOUR || end>Date.now()) throw new Error('END_UTC: expected a past UTC hour');
const start = end-DAYS*24*HOUR;
const warmup = start-(WEEK+1)*HOUR;
const modes = [[60,60],[60,15],[15,15]];

async function loadAsset(api, market) {
  const count = (end-warmup)/STEP+1;
  // Only the open of the bar starting at `end` is used (for final valuation).
  const raw = await api.candles(market,end+STEP,count,'15m');
  const bars = new Map(raw.map(([time,open,,,close]) => [time,{open,close}]));
  for (let t=warmup; t<=end; t+=STEP) {
    const bar = bars.get(t);
    if (!bar || ![bar.open,bar.close].every(p=>Number.isFinite(p) && p>0))
      throw new Error(`${market.symbol}: missing candle ${new Date(t).toISOString()}`);
  }
  // Hyperliquid timestamps a settlement slightly after the hour it belongs to.
  const funding = new Map(await api.history(market,start,Math.min(end+60000,Date.now())));
  for (let t=start+HOUR; t<=end; t+=HOUR) {
    if (!Number.isFinite(funding.get(t))) throw new Error(`${market.symbol}: missing funding ${new Date(t).toISOString()}`);
  }
  return {bars,funding};
}

function observations(a,b) {
  const view = [];
  const baseline = [];
  // At HH:00 the close being scored is excluded. At HH:15 it is known and
  // is the latest of the 168 hourly closes used for the next hour's band.
  let center, sigma;
  for (let t=warmup+STEP; t<=end; t+=STEP) {
    const left = a.bars.get(t-STEP).close, right = b.bars.get(t-STEP).close;
    const spread = Math.log(left/right);
    if (t>=start) {
      const delta = spread-center;
      const side = Math.abs(Math.expm1(delta))>=0.01 && sigma>0 && Math.abs(delta)>=2*sigma ? Math.sign(delta) : 0;
      view.push({t,spread,side,center,left,right,openA:a.bars.get(t).open,openB:b.bars.get(t).open});
    }
    if (t%HOUR===0) {
      baseline.push(spread);
      if (baseline.length>WEEK) baseline.shift();
      center = baseline.reduce((sum,s)=>sum+s,0)/baseline.length;
      sigma = Math.sqrt(baseline.reduce((sum,s)=>sum+(s-center)**2,0)/baseline.length);
    }
  }
  return view;
}

function enter(point) {
  // Positive signal = short A, long B. Quantities remain fixed until exit.
  const priceA = point.openA*(1-point.side*SLIP), priceB = point.openB*(1+point.side*SLIP);
  return {time:point.t,side:point.side,target:point.center,priceA,priceB,
    qtyA:-point.side*NOTIONAL/priceA,qtyB:point.side*NOTIONAL/priceB,funding:0};
}

function liquidationPnl(p,point) {
  const priceA = point.openA*(1+p.side*SLIP), priceB = point.openB*(1-p.side*SLIP);
  const fees = FEE*(2*NOTIONAL+Math.abs(p.qtyA)*priceA+Math.abs(p.qtyB)*priceB);
  return p.qtyA*(priceA-p.priceA)+p.qtyB*(priceB-p.priceB)+p.funding-fees;
}

function simulate(view,a,b,entryMinutes,exitMinutes) {
  let p, previousSide, realized=0, peak=0, drawdown=0, funding=0, targets=0, timeouts=0, profitable=0;
  for (const point of view) {
    const {t,side,spread} = point;
    const entryCheck = t%(entryMinutes*60000)===0;
    if (p) {
      if (t%HOUR===0) {
        // Position already open at settlement. Candle close approximates the mark.
        const payment = -p.qtyA*point.left*a.funding.get(t)-p.qtyB*point.right*b.funding.get(t);
        p.funding += payment;
        funding += payment;
      }
      const crossed = t%(exitMinutes*60000)===0 && p.side*(spread-p.target)<=0;
      if (crossed || t-p.time>=72*HOUR) {
        if (crossed) targets++; else timeouts++;
        const net = liquidationPnl(p,point);
        realized += net;
        profitable += Number(net>0);
        p = null;
      }
    } else if (entryCheck && previousSide!==undefined && side && side!==previousSide && t<end) {
      p = enter(point);
    }
    if (entryCheck) previousSide = side;
    const equity = realized+(p ? liquidationPnl(p,point) : 0);
    peak = Math.max(peak,equity);
    drawdown = Math.max(drawdown,peak-equity);
  }
  const openNet = p ? liquidationPnl(p,view.at(-1)) : 0;
  return {mode:`${entryMinutes}/${exitMinutes}`,targets,timeouts,profitable,open:Number(Boolean(p)),
    realized:realized.toFixed(2),openNet:openNet.toFixed(2),total:(realized+openNet).toFixed(2),
    drawdown:drawdown.toFixed(2),funding:funding.toFixed(2)};
}

const args = process.argv.slice(2);
const pairs = (args.length ? args : ['UNI/TAO','SOL/ETH','BTC/ETH']).map(pair => pair.split('/'));
const configs = JSON.parse(readFileSync(new URL('../venues.json',import.meta.url)));
const api = makeVenue(configs.find(c=>c.id==='hyperliquid'));
const markets = new Map((await api.snapshot()).map(m=>[m.symbol,m]));
const assets = new Map();
for (const pair of pairs) {
  if (pair.length!==2 || pair[0]===pair[1]) throw new Error(`Expected two distinct assets: ${pair}`);
  for (const symbol of pair) {
    if (!markets.has(symbol)) throw new Error(`Unknown Hyperliquid perpetual: ${symbol}`);
    if (!assets.has(symbol)) assets.set(symbol,await loadAsset(api,markets.get(symbol)));
  }
}
console.log(`${new Date(start).toISOString()} — ${new Date(end).toISOString()} | ${NOTIONAL} USDC/leg | fee ${FEE*100}% + slip ${SLIP*100}% per fill`);
for (const [left,right] of pairs) {
  const a=assets.get(left), b=assets.get(right), view=observations(a,b);
  console.log(`${left}/${right}`);
  console.table(modes.map(([entry,exit])=>simulate(view,a,b,entry,exit)));
}
