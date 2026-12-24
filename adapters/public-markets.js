import {HOUR, hourly} from '../public/metrics.js';

const number = v => v == null || v === '' ? NaN : Number(v);
const bySymbol = rows => new Map(rows.map(row => [row.symbol,row]));
const pathKey = m => encodeURIComponent(m.key);

function orderBook(bids, asks, time, level = row => row) {
  const parse = rows => rows.map(level).map(([p,q]) => [number(p),number(q)])
    .filter(([p,q]) => Number.isFinite(p) && Number.isFinite(q) && p>0 && q>0);
  return {time, bids:parse(bids).sort((a,b)=>b[0]-a[0]), asks:parse(asks).sort((a,b)=>a[0]-b[0])};
}

function extended(get) {
  const data = async (path,params) => {
    const response = await get(path,params);
    if (response.status !== 'OK') throw new Error('Extended: '+JSON.stringify(response.error));
    return response.data;
  };
  return {
    async snapshot() {
      const markets = await data('info/markets');
      return markets.filter(m => m.active && !m.isRfq && m.status==='ACTIVE' && m.type==='PERPETUAL')
        .map(m => {
          const stats=m.marketStats;
          return {key:m.name,symbol:m.assetName,quote:m.collateralAssetName,rate:number(stats.fundingRate),
            mark:number(stats.markPrice),bid:number(stats.bidPrice),ask:number(stats.askPrice),time:Date.now(),tradfi:m.category!=='Crypto'};
        });
    },
    async history(m,since,end) {
      // Bounded time ranges avoid opaque cursors with >53-bit integers.
      const events=[];
      for (let from=since; from<end; from+=96*HOUR) {
        const batch=await data(`info/${pathKey(m)}/funding`,{startTime:from,endTime:Math.min(from+96*HOUR-1,end),limit:100});
        for (const row of batch) events.push({end:number(row.T),hours:1,rate:number(row.f)});
      }
      return hourly(events);
    },
    async book(m) {
      const b=await data(`info/markets/${pathKey(m)}/orderbook`);
      return orderBook(b.bid,b.ask,Date.now(),r=>[r.price,r.qty]);
    }
  };
}

function popdex(get) {
  async function page(path,params) {
    const x=await get(path,{category:'Futures',...params});
    if (String(x.code)!=='200') throw new Error('PopDEX: '+x.msg);
    return x;
  }
  async function all(path) {
    const rows=[];
    let cursor='0';
    do {
      const x=await page(path,{limit:100,cursor});
      rows.push(...x.data);
      if (rows.length>=Number(x.total) || x.data.length<100) return rows;
      if (!x.cursor || x.cursor===cursor) throw new Error('PopDEX: неполная страница рынков');
      cursor=x.cursor;
    } while (rows.length<10000);
    throw new Error('PopDEX: слишком много страниц');
  }
  return {
    async snapshot() {
      const [tickers,funding]=await Promise.all([all('public/market/tickers'),all('market/funding-rate')]);
      const rates=bySymbol(funding);
      return tickers.filter(t=>t.status==='Trading' && t.symbol.endsWith('USDT') && number(rates.get(t.symbol)?.fundingRateInterval)>0)
        .map(t=>{
          const f=rates.get(t.symbol),hours=number(f.fundingRateInterval);
          return {key:t.symbol,symbol:t.symbol.slice(0,-4),quote:'USDT',hours,rate:number(f.fundingRate)/hours,
            mark:number(t.markPrice),time:number(t.updatedTime),bid:number(t.bid1Price),ask:number(t.ask1Price)};
        });
    },
    async history(m,since,end) {
      const events=[];
      // Walk backwards by actual timestamps rather than assuming a full page.
      for (let until=end; until>=since-24*HOUR;) {
        const x=await page('market/history/funding-rate',{symbol:m.key,startTime:since-24*HOUR,endTime:until,limit:100});
        if (!x.data.length) break;
        const times=x.data.map(f=>number(f.fundingRateTimestamp));
        const first=Math.min(...times);
        if (!Number.isFinite(first) || first>until) throw new Error('PopDEX: неверная граница истории');
        events.push(...x.data);
        until=first-1;
        if (x.data.length<100) break;
      }
      events.sort((a,b)=>number(a.fundingRateTimestamp)-number(b.fundingRateTimestamp));
      return hourly(events.map((f,i)=>{
        const t=number(f.fundingRateTimestamp);
        const gap=i?(t-number(events[i-1].fundingRateTimestamp))/HOUR:NaN;
        // Do not stretch a payment across a missing record.
        const hours=number(f.fundingRateInterval ?? (gap===m.hours?gap:NaN));
        return {end:t,hours,rate:number(f.fundingRate)};
      }));
    },
    async book(m) {
      const x=await page('public/market/orderbook',{symbol:m.key});
      return orderBook(x.data.bids,x.data.asks,number(x.blockTime));
    }
  };
}

function qfex(get) {
  return {
    source:'bucketed',
    async snapshot() {
      const {data}=await get('md/contracts');
      return data.filter(m=>m.product_type==='Perpetual' && m.funding_interval_minutes>0).map(m=>({
        key:m.ticker_id,symbol:m.base_currency,quote:m.target_currency,mark:number(m.index_price),
        rate:number(m.next_funding_rate)*60/m.funding_interval_minutes,time:Date.now(),tradfi:true,
        hours:m.funding_interval_minutes/60
      }));
    },
    async history(m,since,end) {
      const {data}=await get(`funding/${pathKey(m)}`,{intervalMinutes:60,fromISO:new Date(since).toISOString(),toISO:new Date(end).toISOString()});
      return hourly((data??[]).map(f=>({end:Date.parse(f.windowStart)+HOUR,hours:1,rate:number(f.rate)/m.hours})));
    },
    async book(m) {
      const b=await get(`md/orderbook/${pathKey(m)}`);
      return orderBook(b.bids,b.asks,number(b.timestamp));
    }
  };
}

function evedex(get) {
  return {
    source:'published',
    refreshMs:60000,
    async snapshot() {
      const instruments=await get('market/instrument',{fields:'metrics'});
      return instruments.filter(m=>m.type==='perpetual-futures' && m.trading==='all' && m.marketState==='OPEN' && m.name.endsWith('USD'))
        .map(m=>({key:m.name,symbol:m.name.slice(0,-3),quote:m.to.name==='Tether'?'USDT':m.to.symbol,
          rate:m.fundingRateInterval>0?number(m.fundingRate)/m.fundingRateInterval:NaN,
          mark:number(m.markPrice),time:Date.now(),tradfi:m.isScheduleUsed}));
    },
    async history(m,since,end) {
      const records=[];
      for (let offset=0;;) {
        const x=await get(`market/${pathKey(m)}/funding-rate/history`,{offset,limit:100,sort:'created-at-desc'});
        records.push(...x.list);
        offset+=x.list.length;
        if (!x.list.length || offset>=x.count || Date.parse(x.list.at(-1).createdAt)<=since-24*HOUR) break;
      }
      const points=new Map();
      // A published rate applies AFTER createdAt, up to its stated interval.
      for (const f of records.reverse()) {
        const start=Date.parse(f.createdAt);
        for (const [t,r] of hourly([{end:start+f.interval*HOUR,hours:f.interval,rate:number(f.fundingRate)}])) {
          if (t>=since && t<=end) points.set(t,r);
        }
      }
      return [...points];
    },
    async book(m) {
      const b=await get(`market/${pathKey(m)}/deep`);
      return orderBook(b.bids,b.asks,number(b.t),r=>[r.price,r.quantity]);
    }
  };
}

function usdtFutures(get,defaultHours) {
  let markets, catalogAt=0;
  return {
    async snapshot() {
      if (!markets || Date.now()-catalogAt>5*60000) {
        const [catalog,adjustments]=await Promise.all([get('exchangeInfo'),get('fundingInfo')]);
        const funding=bySymbol(adjustments);
        markets=new Map();
        for (const m of catalog.symbols) {
          if (m.status!=='TRADING' || m.quoteAsset!=='USDT' || m.marginAsset!=='USDT' ||
              !['PERPETUAL','TRADIFI_PERPETUAL'].includes(m.contractType)) continue;
          // Binance omits unadjusted contracts; Aster explicitly lists intervals.
          const hours=funding.has(m.symbol)?number(funding.get(m.symbol).fundingIntervalHours):defaultHours;
          if (hours>0) markets.set(m.symbol,{key:m.symbol,symbol:m.baseAsset,quote:m.quoteAsset,
            hours,tradfi:m.contractType==='TRADIFI_PERPETUAL' || m.symbolType===1});
        }
        catalogAt=Date.now();
      }
      const rates=await get('premiumIndex');
      return rates.filter(r=>markets.has(r.symbol)).map(r=>{
        const m=markets.get(r.symbol);
        return {...m,mark:number(r.markPrice),time:number(r.time),rate:number(r.lastFundingRate)/m.hours};
      });
    },
    async history(m,since,end) {
      // The screener requests at most 30 days, under 1000 even for hourly payouts.
      const records=await get('fundingRate',{symbol:m.key,startTime:since-24*HOUR,endTime:end,limit:1000});
      const events=[];
      for (let i=1;i<records.length;i++) {
        const time=number(records[i].fundingTime);
        const hours=Math.round((time-number(records[i-1].fundingTime))/HOUR);
        if ([1,2,4,8].includes(hours)) events.push({end:time,hours,rate:number(records[i].fundingRate)});
      }
      return hourly(events).filter(([t])=>t>=since && t<=end);
    },
    async book(m) {
      const b=await get('depth',{symbol:m.key,limit:100});
      return orderBook(b.bids,b.asks,number(b.T));
    }
  };
}

function bullet(get) {
  let markets=new Map(),funding=new Map(),catalogAt=0;
  return {
    async snapshot() {
      if (Date.now()-catalogAt>HOUR) {
        const [catalog,fees]=await Promise.all([get('exchangeInfo'),get('fundingInfo')]);
        markets=bySymbol(catalog.symbols.filter(m=>m.status==='TRADING' && m.contractType.includes('Perp')));
        funding=bySymbol(fees);
        catalogAt=Date.now();
      }
      const rates=await get('premiumIndex');
      return rates.filter(r=>markets.has(r.symbol) && funding.has(r.symbol)).map(r=>{
        const m=markets.get(r.symbol);
        return {key:r.symbol,symbol:m.baseAsset,quote:m.quoteAsset,mark:number(r.markPrice),time:number(r.time),
          rate:number(r.estimatedFundingRate)/8,fundingSpread:number(funding.get(r.symbol).fundingSpreadRate),tradfi:m.contractType!=='CryptoPerp'};
      }).filter(m=>Number.isFinite(m.fundingSpread) && m.fundingSpread>=0 && m.fundingSpread<=1);
    },
    async history(m,since,end) {
      const records=await get('fundingRate',{symbol:m.key,startTime:since*1000,endTime:end*1000,limit:1000});
      // Each hourly settlement reports an 8h rate; fundingTime is microseconds.
      return hourly(records.map(f=>({end:number(f.fundingTime)/1000,hours:1,rate:number(f.fundingRate)/8})));
    },
    async book(m) {
      const b=await get('depth',{symbol:m.key,limit:100});
      return orderBook(b.bids,b.asks,number(b.T)/1000);
    }
  };
}

export const publicMarkets={extended,popdex,qfex,evedex,bullet,
  binance:get=>usdtFutures(get,8),aster:get=>usdtFutures(get)};
