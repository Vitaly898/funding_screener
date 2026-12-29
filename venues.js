import ccxt from 'ccxt';
import {publicMarkets} from './adapters/public-markets.js';
import {HOUR, hourly} from './public/metrics.js';

export async function json(url) {
  const res = await fetch(url, {signal:AbortSignal.timeout(12000)});
  if (!res.ok) throw new Error(`HTTP ${res.status} · ${new URL(url).hostname}`);
  return res.json();
}

function lighterStats(host) {
  return new Promise((resolve,reject) => {
    const socket = new WebSocket(`wss://${host}/stream`);
    const timer = setTimeout(() => finish(new Error('Таймаут market_stats')), 12000);
    function finish(err,data) {
      clearTimeout(timer);
      socket.onclose = socket.onerror = socket.onmessage = null;
      socket.close();
      if (err) reject(err); else resolve(data);
    }
    socket.onopen = () => socket.send(JSON.stringify({type:'subscribe',channel:'market_stats/all'}));
    socket.onmessage = e => {
      try {
        const x = JSON.parse(e.data);
        if (x.market_stats) finish(null,x);
      } catch (err) { finish(err); }
    };
    socket.onerror = socket.onclose = () => finish(new Error('Недоступен market_stats'));
  });
}

function lighter(config) {
  const get = async (path,params={}) => {
    const x = await json(`https://${config.host}/api/v1/${path}?${new URLSearchParams(params)}`);
    if (x.code !== 200) throw new Error(x.message || `Lighter ${x.code}`);
    return x;
  };
  let catalog, loaded = 0;
  return {
    async snapshot() {
      if (!catalog || Date.now()-loaded > HOUR) {
        const data = await get('orderBookDetails');
        catalog = new Map(data.order_book_details.filter(m => m.market_type==='perp' && m.status==='active' && !m.is_frozen)
          .map(m => [m.market_id,m]));
        loaded = Date.now();
      }
      const {market_stats,timestamp} = await lighterStats(config.host);
      return Object.values(market_stats).filter(s => catalog.has(s.market_id) && s.current_funding_rate != null)
        .map(s => ({symbol:s.symbol, key:s.market_id, quote:config.quote, rate:Number(s.current_funding_rate)/100,
          time:timestamp,mark:Number(s.mark_price),bid:Number(s.best_bid_price),ask:Number(s.best_ask_price),
          tradfi:catalog.get(s.market_id).funding_premium_multiplier < 100}));
    },
    async history(m,since,end) {
      const x = await get('fundings',{market_id:m.key,resolution:'1h',start_timestamp:since,end_timestamp:end,count_back:0});
      return hourly(x.fundings.filter(f => ['long','short'].includes(f.direction)).map(f => ({
        end:f.timestamp*1000,hours:1,rate:(f.direction==='short' ? -1 : 1)*Math.abs(Number(f.rate))/100
      })));
    },
    async book(m) {
      const x = await get('orderBookOrders',{market_id:m.key,limit:100});
      const levels = a => a.map(i => [Number(i.price),Number(i.remaining_base_amount)]);
      return {time:Date.now(),asks:levels(x.asks),bids:levels(x.bids)};
    }
  };
}

function unified(config) {
  const Exchange = ccxt[config.exchange];
  if (!Exchange) throw new Error(`Неизвестный CCXT ID: ${config.exchange}`);
  const types = config.exchange==='bybit' ? ['linear'] : ['swap'];
  const fetchMarkets = config.dex ? {types:['hip3'],hip3:{dexes:[config.dex]}} : {types};
  const api = new Exchange({timeout:15000,enableRateLimit:true,options:{fetchMarkets,...config.options}});
  const hasHistory = !!api.has.fetchFundingRateHistory;
  let catalogAt = 0;
  return {
    async snapshot() {
      if (Date.now()-catalogAt > HOUR) {
        await api.loadMarkets(true);
        catalogAt = Date.now();
      }
      const params = config.dex ? {...config.params,dex:config.dex} : config.params;
      const rates = await api.fetchFundingRates(undefined,params);
      const rows = [];
      for (const r of Object.values(rates)) {
        const m = api.markets[r.symbol];
        if (!m?.swap || m.active===false || !m.linear || m.settle!==config.quote) continue;
        if (config.dex && (m.info.dex!==config.dex || !m.baseName?.startsWith(`${config.dex}:`))) continue;
        const symbol = config.dex ? m.baseName.slice(config.dex.length+1) : m.base;
        const interval = Number(r.info?.fundingIntervalHour || r.interval?.match(/^(\d+)h$/)?.[1] || config.hours);
        if (!(interval>0) || !Number.isFinite(r.fundingRate)) continue;
        rows.push({symbol,key:r.symbol,quote:config.quote,rate:r.fundingRate/interval,mark:Number(r.markPrice ?? r.info?.markPx),
          hours:interval,time:r.timestamp || Date.now(),bid:Number(r.info?.bid1Price),ask:Number(r.info?.ask1Price),
           volume24h:Number(r.info?.dayNtlVlm), contractSize:m.contractSize || 1, tradfi:config.tradfi ?? false});
      }
      return rows;
    },
    candles(m,end,count,interval='1h') {
      const duration = api.parseTimeframe(interval)*1000;
      return api.fetchOHLCV(m.key,interval,end-count*duration,count,{until:end-1});
    },
    history:hasHistory ? async (m,since,end) => {
      // Short bounded windows fit even a 1h contract on Bybit (200/page).
      // Fetch the preceding event to identify the actual Bybit payout interval.
      const all = [];
      for (let from=since-24*HOUR; from<=end; ) {
        const until = Math.min(end, from+(config.exchange==='hyperliquid' ? 480 : 190)*HOUR-1);
        all.push(...await api.fetchFundingRateHistory(m.key,from,undefined,{until}));
        from = until+1;
      }
      all.sort((a,b) => a.timestamp-b.timestamp);
      return hourly(all.map((e,i) => {
        let hours = m.hours;
        if (config.exchange==='bybit') {
          hours = i ? Math.round((e.timestamp-all[i-1].timestamp)/HOUR) : 0;
          if (![1,2,4,8].includes(hours)) hours=0;
        }
        return {end:e.timestamp,hours,rate:e.fundingRate};
      })).filter(([t]) => t >= since && t <= end);
    } : null,
    async book(m) {
      const b = await api.fetchOrderBook(m.key);
      const levels = side => side.map(([price,size]) => [price,size*m.contractSize]);
      return {time:b.timestamp || Date.now(),asks:levels(b.asks),bids:levels(b.bids)};
    }
  };
}

export function makeVenue(config) {
  if (Object.hasOwn(publicMarkets,config.driver)) {
    return publicMarkets[config.driver]((path,params={})=>json(`${config.base}/${path}?${new URLSearchParams(params)}`));
  }
  if (config.driver==='lighter') return lighter(config);
  if (config.driver==='ccxt') return unified(config);
  throw new Error(`Неизвестный адаптер: ${config.driver}`);
}
