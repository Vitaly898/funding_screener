import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, calculate, spread, hourly, HOUR, comparable, pairHistory } from '../public/metrics.js';

test('rejects ticker collisions, missing prices and incompatible quote units', () => {
  const a={symbol:'BB',mark:2,quote:'USDC'};
  assert.equal(comparable(a,{...a,quote:'USDT',mark:2.01}),true);
  for (const change of [{mark:.001},{mark:NaN},{quote:'BTC'},{symbol:'OTHER'}]) {
    assert.equal(comparable(a,{...a,...change}),false);
  }
});

test('multi-hour settlements cover preceding hours and preserve total', () => {
  const points = hourly([{end: 8*HOUR, hours: 8, rate: .0008}]);
  assert.equal(points.length, 8);
  assert.deepEqual(points[0], [HOUR, .0001]);
  assert.deepEqual(points[7], [8*HOUR, .0001]);
});
test('rank trims a spike but actual average and held keep its sign', () => {
  const stats = summarize([...Array(19).fill(-1), 100], 24);
  assert.equal(stats.typical, -1);
  assert.equal(stats.mean, 81/20);
  assert.equal(stats.reverseHeld, 19/24);
  assert.equal(stats.held, 1/24);
  assert.equal(stats.coverage, 20/24);
});
test('HELD uses the full window, matched timestamps and the displayed direction after funding spread',()=>{
  const left=new Map([[1,1],[2,1],[3,-1],[4,2],[5,0]]);
  const right=new Map([[1,.98],[2,0],[3,0],[5,0]]);
  const {ab,ba}=pairHistory(left,right,96,.05);
  assert.equal(ab.held,1/96);
  assert.equal(ba.held,1/96);
  assert.equal(ab.coverage,4/96);
  assert.equal(pairHistory(left,new Map(),96),null);
});
test('book sides, equal base size, costs and insufficient depth', () => {
  const short = {bids:[[101,2]], asks:[[102,2]]};
  const long = {asks:[[100,1],[101,1]], bids:[[99,2]]};
  assert.deepEqual(spread(short,long), {entry:.01,exit:-.03});
  const r = calculate(short,long,2,.001,.002,.001,0);
  assert.equal(r.entryLong,100.5);
  assert.equal(r.fees, (202+204)*.001+(201+198)*.002);
  assert.equal(r.pnl,-5-r.fees);
  assert.equal(calculate(short,long,3,0,0,0,0),null);
});
