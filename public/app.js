import {APR,HOUR,WINDOW_DAYS,calculate} from './metrics.js';
const $=id=>document.getElementById(id);
const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt=(n,d=2)=>Number.isFinite(n)?n.toLocaleString('ru-RU',{maximumFractionDigits:d}):'—';
const pct=(n,digits=3)=>Number.isFinite(n)?fmt(n*100,digits)+'%':'—';
const apr=n=>Number.isFinite(n)?fmt(n*APR,1)+'%':'—';
const saved=(()=>{try{return JSON.parse(localStorage.desk||'{}')||{};}catch{return {};}})();
let days=WINDOW_DAYS.includes(saved.days)?saved.days:0, off=new Set(saved.off||[]),sort='rank',desc=true,limit=35;
let data={pairs:[],venues:[]}, selected=null, books=null, historyId=0, bookId=0, loadId=0, renderId=0;
const params=p=>new URLSearchParams(p);
const name=id=>data.venues.find(v=>v.id===id)?.name||id;
async function get(path,p={}) {
  const res=await fetch(`${path}?${params(p)}`), x=await res.json();
  if (!res.ok) throw new Error(x.error||String(res.status));
  return x;
}
const fields=['search','min','max','held','coverage'];
for (const id of fields) $(id).value=saved[id]??$(id).value;
$('crypto').checked=!!saved.crypto;
function save(){
  try {localStorage.desk=JSON.stringify({...Object.fromEntries(fields.map(id=>[id,$(id).value])),
    days,off:[...off],pin:$('pin').value,crypto:$('crypto').checked});}catch{}
}
function controls(){
  $('windows').innerHTML=WINDOW_DAYS.map(d=>`<button data-days="${d}" class="${days===d?'active':''}">${d?d+'д':'Сейчас'}</button>`).join('');
  $('chips').innerHTML=data.venues.map(v=>`<button data-id="${escape(v.id)}" class="${off.has(v.id)?'':'active'}">${escape(v.name)}</button>`).join('');
  const pin=$('pin').options.length>1?$('pin').value:saved.pin;
  $('pin').innerHTML='<option value="">Любой бирже</option>'+data.venues.map(v=>`<option value="${escape(v.id)}">${escape(v.name)}</option>`).join('');
  $('pin').value=data.venues.some(v=>v.id===pin)?pin:'';
  $('health').textContent=data.venues.map(v=>`${v.name}: ${v.status}, рынков ${v.markets}${v.historyError?' · история: '+v.historyError:''}`).join(' | ');
}
let displayed=[];
function link(p,label,cls=''){
  const i=displayed.push(p)-1;
  return `<button class="${cls}" data-pair="${i}">${label}</button>`;
}
function render() {
  const version=++renderId;
  const query=$('search').value.toUpperCase().trim(),pin=$('pin').value;
  const active=data.venues.filter(v=>!off.has(v.id));
  const groups=new Map();
  for (const p of data.pairs) {
    if (!p.symbol.toUpperCase().includes(query) || off.has(p.short)||off.has(p.long)||
      (pin && p.short!==pin && p.long!==pin) || ($('crypto').checked && p.tradfi)) continue;
    if (p.rank*APR<Number($('min').value) || ($('max').value && p.rank*APR>Number($('max').value))) continue;
    if (p.cov<Number($('coverage').value)||100*(p.held??0)<Number($('held').value)) continue;
    if (!groups.has(p.symbol)) groups.set(p.symbol,[]);
    groups.get(p.symbol).push(p);
  }
  const all=[...groups.values()].map(ps=>ps.sort((a,b)=>b.rank-a.rank));
  const value=p=>sort==='entry'?p.spread?.entry:p[sort];
  all.sort(([a],[b])=>{
    const av=value(a),bv=value(b);
    if (av==null || bv==null) return (av==null)-(bv==null);
    return (desc?-1:1)*(av-bv);
  });
  const th=(k,t)=>`<th><button data-sort="${k}">${t}${sort===k?(desc?' ↓':' ↑'):''}</button></th>`;
  $('head').innerHTML='<tr><th>Токен</th>'+th('rank',days?'Типичный APR':'APR сейчас')+
    (days?th('mean','Средний APR'):'')+th('held',days?'HELD':'HELD · 7д')+th('cov','Покрытие')+
    '<th>Short</th><th>Long</th>'+th('entry','Вход')+'<th>Закрытие</th>'+
    active.filter(v=>v.id!==pin).map(v=>`<th>${escape(v.name)}</th>`).join('')+'</tr>';
  displayed=[];
  const missing=[];
  $('rows').innerHTML=all.slice(0,limit).map((ps,idx)=>{
    const p=ps[0];
    if (!p.spread) missing.push([idx,p]);
    return `<tr><td>${link(p,escape(p.symbol))}</td><td>${link(p,apr(p.rank),'rank')}</td>`+
      (days?`<td>${apr(p.mean)}</td>`:'')+
      `<td title="Положительных часов: ${Math.round((p.held??0)*(days||7)*24)} из ${(days||7)*24}">${pct(p.held)}</td><td>${pct(p.cov,0)}</td>`+
      `<td>${escape(name(p.short))}</td><td>${escape(name(p.long))}</td><td id="e${idx}">${pct(p.spread?.entry)}</td><td id="x${idx}">${pct(p.spread?.exit)}</td>`+
      active.filter(v=>v.id!==pin).map(v=>{
        const best=ps.find(x=>x.short===v.id||x.long===v.id);
        return `<td>${best?link(best,apr(best.rank)):'—'}</td>`;
      }).join('')+'</tr>';
  }).join('');
  $('empty').textContent=all.length?'':(days?'Нет связок с общей историей под эти фильтры. При первом запуске история загружается постепенно.':'Нет связок под эти фильтры. Проверь выбранные биржи и состояние источников.');
  $('more').hidden=all.length<=limit;
  $('status').textContent=`${all.length} активов · ${data.venues.filter(v=>v.status==='OK').length}/${data.venues.length} источников · обновлено ${new Date().toLocaleTimeString('ru-RU')}`;
  void fillQuotes(missing,version);
}
const pairQuery=p=>({symbol:p.symbol,short:p.short,long:p.long});
async function fillQuotes(list,version){
  for (const [idx,p] of list) {
    if (version!==renderId || document.hidden) return;
    try {
      const s=await get('/api/top',pairQuery(p));
      if (s && version===renderId) {
        p.spread=s;$('e'+idx).textContent=pct(s.entry);$('x'+idx).textContent=pct(s.exit);
      }
    }catch{}
  }
}
async function load(){
  const id=++loadId;
  try { const x=await get('/api/rows',{days});if(id!==loadId)return;data=x;controls();render(); }
  catch(e){if(id===loadId){data.pairs=[];render();$('status').textContent='Ошибка обновления: '+e.message;}}
}
$('windows').onclick=e=>{if(!e.target.dataset.days)return;days=Number(e.target.dataset.days);sort='rank';desc=true;limit=35;save();load();};
$('chips').onclick=e=>{const id=e.target.dataset.id;if(!id)return;if(off.has(id))off.delete(id);else off.add(id);
  if(off.has($('pin').value))$('pin').value='';controls();save();render();};
for (const id of [...fields,'pin','crypto']) $(id).oninput=()=>{off.delete($('pin').value);limit=35;controls();save();render();};
$('head').onclick=e=>{const k=e.target.dataset.sort;if(k){desc=k===sort?!desc:true;sort=k;render();}};
$('more').onclick=()=>{limit+=35;render();};
$('refresh').onclick=load;
$('rows').onclick=e=>{
  if(e.target.dataset.pair===undefined)return;
  selected=displayed[Number(e.target.dataset.pair)];
  $('title').textContent=selected.symbol;
  $('legs').textContent=`Short: ${name(selected.short)}  /  Long: ${name(selected.long)}`;
  $('chartdays').value=String(days||7);$('detail').showModal();loadHistory();loadBooks();
};

function graph(a,b,n){
  const aa=new Map(a),bb=new Map(b),end=Math.floor(Date.now()/HOUR)*HOUR,start=end-(24*n-1)*HOUR;
  const ts=[...new Set([...aa.keys(),...bb.keys()])].filter(t=>t>=start&&t<=end).sort((a,b)=>a-b);
  if(!ts.length)return 'Пока нет истории за период.';
  const sets=[aa,bb,new Map(ts.filter(t=>aa.has(t)&&bb.has(t)).map(t=>[t,aa.get(t)-bb.get(t)]))];
  const vals=sets.flatMap(s=>[...s.values()]).map(v=>v*APR);
  const hi=Math.max(0,...vals)||.01,lo=Math.min(0,...vals);
  const y=v=>16+(hi-v)/(hi-lo)*140,x=t=>65+(t-start)/(end-start)*625;
  const colors=['#ffa391','#8ebeff','#89e1bb'];
  const paths=sets.map((s,i)=>{
    let prev=null,d='';
    for (const t of ts) if(s.has(t)) {
      const xx=x(t).toFixed(2),yy=y(s.get(t)*APR).toFixed(2);
      d+=(prev===t-HOUR?'L':'M')+xx+','+yy+'l0.2,0 ';prev=t;
    }
    return `<path d="${d}" stroke="${colors[i]}" stroke-width="1.7" fill="none"/>`;
  }).join('');
  const date=t=>new Date(t).toLocaleDateString('ru-RU');
  return `<svg viewBox="0 0 710 185" role="img" aria-label="Фандинг short, long и их разница в APR"><path d="M65 ${y(0)}H690" stroke="#455150"/>
    <text x="2" y="18">${fmt(hi,1)}%</text><text x="2" y="156">${fmt(lo,1)}%</text><text x="65" y="178">${date(start)}</text>
    <text x="690" y="178" text-anchor="end">${date(end)}</text>${paths}</svg>`;
}
async function loadHistory(){
  const id=++historyId,n=Number($('chartdays').value);
  $('chart').textContent='Загрузка истории…';$('provenance').textContent='';
  try {const h=await get('/api/history',{...pairQuery(selected),days:n});if(id!==historyId)return;
    $('chart').innerHTML=graph(h.short,h.long,n);
    const labels={settled:'история начислений',observed:'локальные наблюдения',bucketed:'ряд ставок QFEX с переносом последнего значения',published:'опубликованные ставки EVEDEX'};
    const sources=h.sources.map(s=>labels[s]??s);
    $('provenance').textContent=`Short: ${sources[0]}, ${h.short.length} ч · Long: ${sources[1]}, ${h.long.length} ч. ${h.errors.join('; ')}`;
  }catch(e){if(id===historyId)$('chart').textContent=e.message;}
}
async function loadBooks(){
  const id=++bookId;books=null;$('calc').textContent='Загрузка стаканов…';
  try {const x=await get('/api/books',pairQuery(selected));if(id!==bookId)return;books=x;calc();}
  catch(e){if(id===bookId)$('calc').textContent=e.message;}
}
function calc(){
  if(!books)return;
  if(Date.now()-Math.min(books.short.time,books.long.time)>15000){
    $('calc').textContent='Стаканы устарели. Обнови их для расчёта.';return;
  }
  const r=calculate(books.short,books.long,$('size').valueAsNumber,$('sf').valueAsNumber/100,$('lf').valueAsNumber/100,books.shortRate,books.longRate);
  if(!r){$('calc').textContent='Проверь объём и комиссии: для расчёта нужна глубина всех четырёх сторон на весь объём.';return;}
  $('calc').innerHTML=`<strong>Вход ${pct((r.entryShort-r.entryLong)/r.entryLong)} · закрытие ${pct((r.closeLong-r.closeShort)/r.entryLong)}</strong><br>
    Long: купить ${fmt(r.entryLong,8)} → продать ${fmt(r.closeLong,8)} · Short: продать ${fmt(r.entryShort,8)} → выкупить ${fmt(r.closeShort,8)}<br>
    Комиссии: ${fmt(r.fees,5)} ${escape(books.currency)} · Результат закрытия сейчас: ${fmt(r.pnl,5)} ${escape(books.currency)}<br>
    Окупаемость: ${r.hours===null?'нет оценки при текущих ставках':fmt(r.hours,1)+' ч'}`;
}
$('chartdays').onchange=loadHistory;$('rebook').onclick=loadBooks;
for(const id of ['size','sf','lf'])$(id).oninput=calc;
$('close').onclick=()=>$('detail').close();
$('detail').onclose=()=>{selected=null;books=null;bookId++;historyId++;};
setInterval(()=>{if(books)calc();},2000);
setInterval(()=>{if(!document.hidden && !selected)load();},20000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden && !selected)load();});
load();
