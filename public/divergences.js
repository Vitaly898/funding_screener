const $ = id => document.getElementById(id);
const format = (n, digits) => Number.isFinite(n)
  ? n.toLocaleString('ru-RU', {maximumFractionDigits:digits}) : '—';
const percent = (n, digits) => Number.isFinite(n) ? format(100*n, digits) + '%' : '—';
const dollars = n => Number.isFinite(n) ? `${format(n,2)} $` : '—';
let latest;
const PAIRS_PER_PAGE = 20;
let page = 1;
let universe, selected, detailVersion = 0;

function drawChart() {
  const width = $('ratio-chart').clientWidth;
  if (!latest || width < 100) return;
  const history = latest.history, bands = latest.bands;
  const first = history[0][0], last = history.at(-1)[0], hour = 3600000;
  const values = history.map(point => point[1]);
  const visibleEvents = latest.events.map((e,i)=>({
    ...e, number:i+1, target:Math.exp(e.center), finish:e.status==='open' ? last : e.start+e.hours*hour,
  })).filter(e => e.finish>=first && e.start<=last);
  const targets = visibleEvents.map(e=>e.target);
  const min = Math.min(...bands.map(b=>b[1]), ...values, ...targets);
  const max = Math.max(...bands.map(b=>b[2]), ...values, ...targets);
  const pad = Math.max((max-min)*0.1, latest.mean*0.00001);
  const left = 61, right = width-12, top = 14, bottom = 205;
  const x = i => left + i*(right-left)/(values.length-1);
  const y = price => bottom - (price-min+pad)*(bottom-top)/(max-min+2*pad);
  const point = (i,value) => `${x(i).toFixed(2)},${y(value).toFixed(2)}`;
  const path = values.map((value,i)=>point(i,value)).join(' ');
  const mid = bands.map((b,i)=>point(i,b[0])).join(' ');
  const area = bands.map((b,i)=>point(i,b[2])).concat(bands.map((b,i)=>point(i,b[1])).reverse()).join(' ');
  let grid = '', dates = '', hits = '';
  for (let i=0; i<=3; i++) {
    const price = min-pad+i*(max-min+2*pad)/3;
    grid += `<path d="M${left},${y(price)} H${right}" stroke="var(--line)"/>
      <text x="${left-6}" y="${y(price)+3}" text-anchor="end">${format(price,5)}</text>`;
  }
  for (const i of [0, Math.floor(values.length/2), values.length-1]) {
    const date = new Date(history[i][0]).toLocaleDateString('ru-RU',{day:'2-digit',month:'2-digit'});
    dates += `<text x="${x(i)}" y="228" text-anchor="${i===0?'start':i===values.length-1?'end':'middle'}">${date}</text>`;
  }
  const step = x(1)-left;
  for (const [i, [time, price]] of history.entries()) {
    hits += `<rect x="${x(i)-step/2}" y="${top}" width="${step}" height="${bottom-top}" fill="transparent">
      <title>${new Date(time).toLocaleString('ru-RU')} · ${format(price,6)}</title></rect>`;
  }
  let segments = '', markers = '';
  function marker(e, time, type) {
    const i = (time-first)/hour, price = values[i];
    const names = {entry:'Вход',returned:'Выход · возврат',timeout:'Выход · 72 часа'};
    const title = `№${e.number} · ${names[type]} · ${new Date(time).toLocaleString('ru-RU')} · A/B ${format(price,6)} · цель ${format(e.target,6)}`;
    const shapes = {entry:'<path d="M0,-6 L5,4 H-5 Z" fill="#ffd480"/>',
      returned:'<circle r="4.5" fill="var(--mint)"/>',
      timeout:'<path d="M-5,-5 L5,5 M-5,5 L5,-5" stroke="var(--red)" stroke-width="3"/>'};
    return `<g class="episode-marker" data-type="${type}" transform="translate(${point(i,price)})"><title>${title}</title><circle r="7" fill="var(--bg)"/>${shapes[type]}</g>`;
  }
  for (const e of visibleEvents) {
    const from = (Math.max(e.start,first)-first)/hour, to = (Math.min(e.finish,last)-first)/hour;
    segments += `<path d="M${x(from)},${y(e.target)} H${x(to)}" stroke="#ffd480" stroke-width="2" stroke-dasharray="4 2" fill="none"/>`;
    if (e.start>=first) markers += marker(e,e.start,'entry');
    if (e.status!=='open' && e.finish<=last) markers += marker(e,e.finish,e.status);
  }
  $('ratio-chart').innerHTML = `<svg width="100%" height="238" role="img" aria-label="Отношение цен, цели и сигналы эпизодов выбранного периода">
    ${grid}<polygon points="${area}" fill="var(--blue)" opacity=".12"/>
    <polyline points="${mid}" fill="none" stroke="var(--blue)" stroke-dasharray="5 4"/>
    <polyline points="${path}" fill="none" stroke="var(--mint)" stroke-width="2"/>
    ${segments}${dates}${hits}${markers}</svg>`;
  $('chart-counts').textContent = `Сигналы периода: ${visibleEvents.length} · возвратов ${visibleEvents.filter(e=>e.status==='returned').length} · таймаутов ${visibleEvents.filter(e=>e.status==='timeout').length} · открыто ${visibleEvents.filter(e=>e.status==='open').length}`;
}

async function showPair(pair, scroll=false) {
  const version = ++detailVersion;
  selected = pair;
  $('result').hidden = true;
  $('detail-status').textContent = `Загрузка ${pair}…`;
  try {
    const response = await fetch(`/api/divergences?days=${$('period').value}&pair=`+encodeURIComponent(pair));
    const data = await response.json();
    if (version!==detailVersion) return;
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    latest = data;
    $('detail-status').textContent = '';
    $('pair-title').textContent = pair;
    $('ratio').textContent = format(data.mean*(1+data.deviation), 6);
    $('deviation').textContent = percent(data.deviation, 2);
    $('z').textContent = format(data.z, 2);
    $('corr').textContent = format(data.correlation, 2);
    const r=data.results;
    $('economics').textContent=r ? `Чистый результат: ${dollars(r.net)} · Без лучшей сделки: ${dollars(r.withoutBest)} · Худшая закрытая: ${dollars(r.worst)} · Минус внутри сделки при ×3: ${percent(r.marginDip,1)}` : 'Денежный результат недоступен: неполная история фандинга.';
    $('direction').textContent = data.long
      ? `Относительно недельной нормы отстал ${data.long}. Позиция на схождение: long ${data.long} / short ${data.short}. Текущий фандинг: ${percent(data.funding,5)} за час.`
      : 'Направление на схождение не определено.';
    $('result').hidden = false;
    $('episodes').replaceChildren();
    for (const e of [...data.events].reverse()) {
      const tr = $('episodes').insertRow();
      const outcome = e.status==='returned' ? `Возврат за ${e.hours} ч` : e.status==='timeout' ? 'Не вернулась за 72 ч' : 'Ещё открыт';
      const pnl=dollars(r?.byStart[e.start]);
      for (const text of [new Date(e.start).toLocaleString('ru-RU'),e.side>0?data.quote:data.base,percent(e.peak,2),outcome,
        e.status==='open'&&pnl!=='—'?`${pnl} (оценка)`:pnl])
        tr.insertCell().textContent = text;
    }
    drawChart();
    if (scroll) $('result').scrollIntoView({block:'start'});
  } catch (error) {
    if (version!==detailVersion) return;
    latest = null;
    $('result').hidden = true;
    $('detail-status').textContent = `Нет данных ${pair}: ${error.message}`;
  }
}

function addPairButton(tr,p) {
  const pair=`${p.base}/${p.quote}`, button=document.createElement('button');
  button.textContent=pair;
  button.className='rank';
  button.onclick=()=>{$('period').value='30';void showPair(pair,true);};
  tr.insertCell().append(button);
}

function renderPairs(refresh=false) {
  if (!universe) return;
  const minReturns = Number($('min-returns').value), rate = Number($('min-rate').value)/100;
  const peak = Number($('min-peak').value)/100;
  const minVolume = Math.max(1.5,Number($('min-volume').value))*1e6;
  const shortRate=Math.max(60,Number($('short-rate').value))/100;
  const shortlist=universe.shortlist.filter(p=>p.fraction>=shortRate && p.previous.fraction>=shortRate);
  $('shortlist').replaceChildren();
  for(const p of shortlist){
    const tr=$('shortlist').insertRow();
    addPairButton(tr,p);
    for(const text of [`${p.previous.returned}/${p.previous.returned+p.previous.expired}`,`${p.returned}/${p.returned+p.expired}`,
      dollars(p.previousNet),dollars(p.net),p.open?'Открыт':'Ждём сигнала'])tr.insertCell().textContent=text;
  }
  $('short-status').textContent=`Прошли отбор: ${shortlist.length}.`+(universe.missingFunding?` Неполная история фандинга ещё у ${universe.missingFunding} пар.`:'');
  const rows = universe.pairs.filter(p => universe.volumeBySymbol[p.base]>=minVolume &&
    universe.volumeBySymbol[p.quote]>=minVolume && p.returned>=minReturns && (p.fraction??0)>=rate && (p.amplitude??0)>=peak);
  const pages = Math.ceil(rows.length/PAIRS_PER_PAGE);
  page = Math.max(1,Math.min(page,pages));
  const offset = (page-1)*PAIRS_PER_PAGE;
  $('pair-pages').hidden = pages<=1;
  $('prev-page').disabled = page===1;
  $('next-page').disabled = page>=pages;
  $('page-info').textContent = `Страница ${page} из ${pages} · пары ${offset+1}–${Math.min(offset+PAIRS_PER_PAGE,rows.length)} из ${rows.length}`;
  $('pairs').replaceChildren();
  for (const p of rows.slice(offset,offset+PAIRS_PER_PAGE)) {
    const tr = $('pairs').insertRow();
    addPairButton(tr,p);
    tr.insertCell().textContent=[p.base,p.quote].map(s=>format(universe.volumeBySymbol[s]/1e6,2)).join(' / ');
    for (const text of [p.count,p.returned,p.expired,percent(p.fraction,0),percent(p.amplitude,2),
      p.hours==null?'—':`${p.hours} ч`,percent(p.deviation,2)]) tr.insertCell().textContent = text;
  }
  $('status').textContent = `Полная история и оборот: ${universe.markets}/${universe.total} контрактов · Под фильтрами: ${rows.length} из ${universe.pairs.length} пар · Закрытие: ${new Date(universe.end).toLocaleString('ru-RU')}`;
  $('skipped').textContent = universe.skipped.length ? 'Пропущены: '+universe.skipped.join(' · ') : '';
  if (!rows.length&&!shortlist.length) {
    ++detailVersion;
    selected = null;
    $('result').hidden = true;
    $('detail-status').textContent = 'Нет пар под выбранные условия. Можно снизить пороги.';
    return;
  }
  const top=shortlist[0]??rows[0];
  if (![...rows,...shortlist].some(p => `${p.base}/${p.quote}`===selected)) void showPair(`${top.base}/${top.quote}`);
  else if (refresh) void showPair(selected);
}

async function load() {
  if ($('refresh').disabled) return;
  $('refresh').disabled = true;
  try {
    const response = await fetch('/api/divergence-pairs');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    universe = data;
    renderPairs(true);
  } catch (error) {
    ++detailVersion;
    universe = null;
    $('pair-pages').hidden = true;
    $('pairs').replaceChildren();
    $('shortlist').replaceChildren();
    $('short-status').textContent='Нет данных';
    $('skipped').textContent = $('detail-status').textContent = '';
    $('result').hidden = true;
    $('status').textContent = 'Не удалось подобрать пары: '+error.message;
  } finally {
    $('refresh').disabled = false;
  }
}
new ResizeObserver(drawChart).observe($('ratio-chart'));
$('period').onchange = () => { if(selected)void showPair(selected); };
$('short-rate').oninput = () => renderPairs();
$('prev-page').onclick = () => { page--; renderPairs(); };
$('next-page').onclick = () => { page++; renderPairs(); };
for (const id of ['min-volume','min-returns','min-rate','min-peak']) $(id).oninput = () => {
  page = 1;
  renderPairs();
};
$('refresh').onclick = load;
setInterval(() => { if (!document.hidden) void load(); }, 60000);
void load();
