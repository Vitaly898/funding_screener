const $=id=>document.getElementById(id);
const detailsByPair=new Map(snapshot.map(p=>[`${p.base}/${p.quote}`,p]));
let pair=null, days=30, selectedFromMonth=false;
const rounded=(n,d=0)=>n.toLocaleString('ru-RU',{maximumFractionDigits:d});
const dollars=n=>Number.isFinite(n)?`${n>=0?'+':'−'}$${rounded(Math.abs(n))}`:'—';
const date=(t,time=false)=>new Intl.DateTimeFormat('ru-RU',{timeZone:'UTC',day:'2-digit',month:'2-digit',...(time?{hour:'2-digit',minute:'2-digit'}:{})}).format(t);
const pairName=p=>`${p.base} / ${p.quote}`;
function choose(p,fromMonth=false){
  pair=p;selectedFromMonth=fromMonth;
  if(fromMonth)days=30;
  render();
  $('name').focus({preventScroll:true});
  $('card').scrollIntoView({behavior:'smooth',block:'start'});
}
function pairButton(row,p,fromMonth=false){
  const b=document.createElement('button');
  b.textContent=pairName(p);b.setAttribute('aria-controls','card');
  b.onclick=()=>choose(p,fromMonth);
  row.insertCell().append(b);
  row.onclick=e=>{if(!e.target.closest('button,a'))choose(p,fromMonth);};
}
function render(){
  const rate=Math.max(60,$('rate').valueAsNumber||60);
  const shown=snapshot.filter(p=>[30,90].every(n=>{
    const data=p.periods[n];
    return data.count>=(n===30?5:12) && data.returned*100>=rate*data.count && data.withoutBest>0 && data.net>0;
  }));
  if(!selectedFromMonth&&!shown.includes(pair))pair=shown[0];
  $('count').textContent=shown.length;$('pairs').replaceChildren();$('card').hidden=!pair;
  for(const p of shown){
    const r=$('pairs').insertRow();r.classList.toggle('selected',p===pair);
    pairButton(r,p);
    for(const n of [90,30]){
      const v=p.periods[n];r.insertCell().innerHTML=`<b>${v.returned}/${v.count}</b> <span class="pnl">${dollars(v.net)}</span>`;
    }
    r.insertCell().innerHTML=`<span class="pill ${p.status==='Эпизод открыт'?'active':''}">${p.status}</span>`;
    const arrow=r.insertCell();arrow.className='arrow';arrow.textContent=p===pair?'Выбрана':'→';
  }
  if(!shown.length){const c=$('pairs').insertRow().insertCell();c.colSpan=5;c.textContent='В этом срезе ни одна пара не прошла оба периода.';}
  renderMonth();
  if(!pair)return;
  const data=pair.periods[days];$('name').textContent=pairName(pair);
  document.querySelectorAll('[data-days]').forEach(b=>b.setAttribute('aria-pressed',String(Number(b.dataset.days)===days)));
  const metrics=[['Чистый результат',data.net],['Без лучшей сделки',data.withoutBest],['Худшая закрытая сделка',data.worst],['Минус внутри сделки · ×3',data.low]];
  $('metrics').innerHTML=metrics.map(([label,value],i)=>`<div class="metric"><span>${label}</span><strong class="${value<0?'neg':'pos'}">${i===3&&Number.isFinite(value)?rounded(value,1)+'%':dollars(value)}</strong></div>`).join('');
  const values=data.points.flat(),min=Math.min(...values),range=Math.max(...values)-min||1;
  const line=k=>data.points.map((r,i)=>`${8+i*744/(data.points.length-1)},${95-(r[k]-min)*82/range}`).join(' ');
  $('chart').setAttribute('preserveAspectRatio','none');
  $('chart').innerHTML=`<path d="M0 30H760 M0 60H760 M0 90H760" stroke="#283833"/><polyline points="${line(1)}" fill="none" stroke="#aac9f3" stroke-dasharray="4 3"/><polyline points="${line(0)}" fill="none" stroke="#98e9bd" stroke-width="1.6"/>`;
  $('dates').innerHTML=`<small>${date(data.first)} UTC</small><small>${date(data.last)} UTC</small>`;
  $('episode-title').textContent=`Эпизоды: ${data.trades.length} · возвратов ${data.returned} · таймаутов ${data.count-data.returned}`;
  $('episodes').innerHTML=data.trades.slice().reverse().map(e=>`<tr><td>${date(e.at,true)}</td><td>Шорт ${e.side>0?pair.base:pair.quote} / лонг ${e.side>0?pair.quote:pair.base}</td><td>${{returned:'Цель',timeout:'Таймаут',open:'Открыт'}[e.status]}</td><td>${e.hours}</td><td>${dollars(e.net)}${e.status==='open'?' (оценка)':''}</td></tr>`).join('');
  $('signal').textContent=pair.status;
  $('decision').textContent=pair.status==='Эпизод открыт'?'Текущий эпизод пропускаем. Бот будет ждать следующего сигнала.':'Бот начнёт ждать нового сигнала на закрытии часа.';
}
document.querySelectorAll('[data-days]').forEach(b=>b.onclick=()=>{days=Number(b.dataset.days);render();});
$('rate').oninput=render;
let monthPage=0;
const pageSize=5;
function renderMonth(){
  const first=monthPage*pageSize,rows=monthlyPairs.slice(first,first+pageSize);
  $('month-rows').replaceChildren();
  for(const p of rows){
    const r=$('month-rows').insertRow();
    const detail=detailsByPair.get(`${p.base}/${p.quote}`);
    r.classList.toggle('selected',detail===pair);
    pairButton(r,detail,true);
    for(const text of [p.count,p.returned,p.expired,rounded(p.fraction,1)+'%',rounded(p.hours,1)+' ч',rounded(p.deviation,2)+'%']){
      r.insertCell().textContent=text;
    }
  }
  $('month-page').textContent=`Пары ${first+1}–${first+rows.length} из ${monthlyPairs.length}`;
  $('prev-page').disabled=monthPage===0;
  $('next-page').disabled=first+rows.length>=monthlyPairs.length;
}
$('prev-page').onclick=()=>{monthPage--;renderMonth();};
$('next-page').onclick=()=>{monthPage++;renderMonth();};
render();
