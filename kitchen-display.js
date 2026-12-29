(()=>{
'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const api=async(url,options={})=>{const response=await fetch('/api'+url,{credentials:'include',cache:'no-store',headers:{'content-type':'application/json',...(options.headers||{})},...options});const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||'Request failed');return data};
let businessId=null,orders=[],signature='',busy=false,interval=null,lastError='',clockInterval=null;
function formatPreparingElapsed(startValue){
 const start=new Date(startValue).getTime();
 const elapsed=Math.max(0,Math.floor((Date.now()-(Number.isFinite(start)?start:Date.now()))/1000));
 const hours=Math.floor(elapsed/3600),minutes=Math.floor((elapsed%3600)/60),seconds=elapsed%60;
 return hours>0?`${hours}:${String(minutes).padStart(2,'0')}:${String(seconds).padStart(2,'0')}`:`${String(minutes).padStart(2,'0')}:${String(seconds).padStart(2,'0')}`;
}
function updateTimers(){document.querySelectorAll('[data-preparing-start]').forEach(el=>{const value=el.querySelector('.prep-timer-value');if(value)value.textContent=formatPreparingElapsed(el.dataset.preparingStart);});}
const moneyTime=value=>{const date=new Date(value);return Number.isNaN(date.getTime())?'':date.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})};
const localDayKey=value=>{const date=new Date(value);if(Number.isNaN(date.getTime()))return '';return date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0')};
const displayDate=value=>{const date=new Date(value);if(Number.isNaN(date.getTime()))return '';return String(date.getDate()).padStart(2,'0')+'/'+String(date.getMonth()+1).padStart(2,'0')+'/'+date.getFullYear()};
function addDailyOrderNumbers(allOrders){
 const sorted=[...allOrders].sort((a,b)=>new Date(a.createdAt)-new Date(b.createdAt)||String(a.id).localeCompare(String(b.id)));
 const counters=new Map();
 const numbered=new Map();
 sorted.forEach(order=>{const day=localDayKey(order.createdAt);if(!day)return;const next=(counters.get(day)||0)+1;counters.set(day,next);numbered.set(String(order.id),next)});
 return allOrders.map(order=>({...order,dailyOrderNumber:numbered.get(String(order.id))??null}));
}
function render(next){
 const nextSignature=JSON.stringify(next.map(o=>({id:o.id,status:o.status,updatedAt:o.updatedAt,items:o.items,createdAt:o.createdAt,orderNumber:o.orderNumber,dailyOrderNumber:o.dailyOrderNumber,menu:o.menu})));
 if(nextSignature===signature)return;
 const oldIds=new Set(orders.map(o=>String(o.id)));orders=next;signature=nextSignature;
 $('orderCount').textContent=String(orders.length);
 if(!orders.length){$('orders').innerHTML='<div class="empty" style="grid-column:1/-1"><div class="symbol">🍃</div><h2>Kitchen is all clear</h2><p>New orders will appear here as soon as they are sent to the kitchen.</p></div>';return;}
 $('orders').innerHTML=orders.map(o=>{
  const fresh=!oldIds.has(String(o.id));
  const dishes=(o.items||[]).map(i=>'<div class="dish"><span>'+esc(i.itemName)+'</span><span class="qty">× '+Number(i.quantity||0)+'</span></div>').join('');
  const created=new Date(o.createdAt);
  const date=displayDate(o.createdAt);
  const time=moneyTime(o.createdAt);
  const orderLabel=o.dailyOrderNumber?'Order #'+o.dailyOrderNumber:'Order';
  const preparing=String(o.status).toUpperCase()==='PREPARING';
  const preparingTimer=preparing?'<div class="prep-timer" data-preparing-start="'+esc(o.updatedAt||o.createdAt)+'"><span class="prep-timer-label">PREPARATION TIME</span><strong class="prep-timer-value">00:00</strong><span class="prep-timer-running">Running</span></div>':'';
  const prepButton=preparing?'':'<button class="action preparing" data-status="PREPARING" type="button" style="background:#e8eee5;color:var(--green2);border:1px solid #d3dfcf">Mark Preparing</button>';
  return '<article class="order'+(fresh?' new':'')+'" data-order="'+esc(o.id)+'"><div class="order-head"><div class="number">'+esc(orderLabel)+(preparing?'<div style="font-size:12px;color:var(--green);margin-top:4px">Preparing</div>'+preparingTimer:'')+'</div><div class="time-wrap"><div class="time">'+esc(time)+'</div></div></div><div class="items">'+(dishes||'<div class="dish">Item details unavailable</div>')+'</div><div class="meta"><span>📅 '+esc(date)+'</span><span>🕒 '+esc(time)+'</span><span>🍽 '+esc(o.menu?.name||'Menu')+'</span></div><div class="actions"><button class="action ready" data-status="DELIVERED" type="button">✓ Mark Ready</button>'+prepButton+'<button class="action decline" data-status="CANCELLED" type="button">Decline</button></div></article>';
 }).join('');
 updateTimers();
}
async function load(){
 if(busy)return;busy=true;
 try{
  if(!businessId){const list=await api('/businesses');const selected=Array.isArray(list)?list[0]:null;if(!selected?.id)throw new Error('No business is available for this account. Please sign in to the business workspace.');businessId=selected.id;$('businessName').textContent=(selected.name||'Restaurant')+' · Kitchen';}
  const data=await api('/businesses/'+encodeURIComponent(businessId)+'/orders');
  const allOrders=Array.isArray(data)?data:[];
  const numbered=addDailyOrderNumbers(allOrders);
  const accepted=numbered.filter(o=>['ACCEPTED','PREPARING'].includes(String(o.status).toUpperCase()));
  render(accepted);lastError='';$('liveText').textContent='LIVE';
 }catch(error){
  lastError=error.message||'Unable to load kitchen orders';$('liveText').textContent='OFFLINE';
  if(!orders.length)$('orders').innerHTML='<div class="error" style="grid-column:1/-1"><strong>Kitchen display could not connect</strong><p>'+esc(lastError)+'</p><p>Check that you are signed in and have Orders access, then refresh this page.</p></div>';
 }finally{busy=false;}
}
async function update(button,id,status){
 if(status==='CANCELLED'&&!window.confirm('Decline this order? It will be removed from the kitchen queue.'))return;
 const card=button.closest('[data-order]');if(!card)return;
 card.querySelectorAll('button').forEach(b=>b.disabled=true);const old=button.textContent;button.textContent=status==='DELIVERED'?'Saving…':status==='PREPARING'?'Updating…':'Declining…';
 try{await api('/orders/'+encodeURIComponent(id)+'/status',{method:'PATCH',body:JSON.stringify({status})});if(status!=='PREPARING'){orders=orders.filter(o=>String(o.id)!==String(id));}else{orders=orders.map(o=>String(o.id)===String(id)?{...o,status:'PREPARING'}:o);}signature='';render(orders);updateTimers();$('liveText').textContent=status==='PREPARING'?'Order marked preparing':status==='DELIVERED'?'Order marked ready':'Order declined';await load();}
 catch(error){window.alert(error.message||'Unable to update order');card.querySelectorAll('button').forEach(b=>b.disabled=false);button.textContent=old;}
}
$('orders').addEventListener('click',event=>{const button=event.target.closest('[data-status]');if(!button)return;const card=button.closest('[data-order]');if(card)update(button,card.dataset.order,button.dataset.status)});
$('refresh').addEventListener('click',async()=>{const button=$('refresh');if(!button||button.disabled)return;button.disabled=true;button.textContent='Refreshing…';try{while(busy)await new Promise(resolve=>setTimeout(resolve,100));await load();}finally{button.disabled=false;button.textContent='Refresh';}});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)load()});
load();interval=setInterval(()=>{if(!document.hidden)load()},1500);clockInterval=setInterval(updateTimers,1000);
window.addEventListener('beforeunload',()=>{if(interval)clearInterval(interval);if(clockInterval)clearInterval(clockInterval)});
})();