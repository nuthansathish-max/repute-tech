(()=>{
'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const api=async(url,options={})=>{const response=await fetch('/api'+url,{credentials:'include',cache:'no-store',headers:{'content-type':'application/json',...(options.headers||{})},...options});const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||'Request failed');return data};
let businessId=null,orders=[],signature='',busy=false,interval=null,lastError='';
const moneyTime=value=>{const date=new Date(value);return Number.isNaN(date.getTime())?'':date.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})};
function render(next){
 const nextSignature=JSON.stringify(next.map(o=>({id:o.id,status:o.status,updatedAt:o.updatedAt,items:o.items,createdAt:o.createdAt,orderNumber:o.orderNumber,menu:o.menu})));
 if(nextSignature===signature)return;
 const oldIds=new Set(orders.map(o=>String(o.id)));orders=next;signature=nextSignature;
 $('orderCount').textContent=String(orders.length);
 if(!orders.length){$('orders').innerHTML='<div class="empty" style="grid-column:1/-1"><div class="symbol">🍃</div><h2>Kitchen is all clear</h2><p>New orders will appear here as soon as they are sent to the kitchen.</p></div>';return;}
 $('orders').innerHTML=orders.map(o=>{
  const fresh=!oldIds.has(String(o.id));
  const dishes=(o.items||[]).map(i=>'<div class="dish"><span>'+esc(i.itemName)+'</span><span class="qty">× '+Number(i.quantity||0)+'</span></div>').join('');
  const created=new Date(o.createdAt);
  const date=Number.isNaN(created.getTime())?'':created.toLocaleDateString();
  const time=moneyTime(o.createdAt);
  return '<article class="order'+(fresh?' new':'')+'" data-order="'+esc(o.id)+'"><div class="order-head"><div class="number">'+esc(o.orderNumber||'Order')+'</div><div class="time">'+esc(time)+'</div></div><div class="items">'+(dishes||'<div class="dish">Item details unavailable</div>')+'</div><div class="meta"><span>📅 '+esc(date)+'</span><span>🕒 '+esc(time)+'</span><span>🍽 '+esc(o.menu?.name||'Menu')+'</span></div><div class="actions"><button class="action ready" data-status="DELIVERED" type="button">✓ Mark Ready</button><button class="action decline" data-status="CANCELLED" type="button">Decline</button></div></article>';
 }).join('');
}
async function load(){
 if(busy)return;busy=true;
 try{
  if(!businessId){const list=await api('/businesses');const selected=Array.isArray(list)?list[0]:null;if(!selected?.id)throw new Error('No business is available for this account. Please sign in to the business workspace.');businessId=selected.id;$('businessName').textContent=(selected.name||'Restaurant')+' · Kitchen';}
  const data=await api('/businesses/'+encodeURIComponent(businessId)+'/orders?status=ACCEPTED');
  const accepted=Array.isArray(data)?data.filter(o=>String(o.status).toUpperCase()==='ACCEPTED'):[];
  render(accepted);lastError='';$('liveText').textContent='Live · updates every 1.5 sec';
 }catch(error){
  lastError=error.message||'Unable to load kitchen orders';$('liveText').textContent='Connection issue';
  if(!orders.length)$('orders').innerHTML='<div class="error" style="grid-column:1/-1"><strong>Kitchen display could not connect</strong><p>'+esc(lastError)+'</p><p>Check that you are signed in and have Orders access, then refresh this page.</p></div>';
 }finally{busy=false;}
}
async function update(button,id,status){
 if(status==='CANCELLED'&&!window.confirm('Decline this order? It will be removed from the kitchen queue.'))return;
 const card=button.closest('[data-order]');if(!card)return;
 card.querySelectorAll('button').forEach(b=>b.disabled=true);const old=button.textContent;button.textContent=status==='DELIVERED'?'Saving…':'Declining…';
 try{await api('/orders/'+encodeURIComponent(id)+'/status',{method:'PATCH',body:JSON.stringify({status})});orders=orders.filter(o=>String(o.id)!==String(id));signature='';render(orders);$('liveText').textContent=status==='DELIVERED'?'Order marked ready':'Order declined';await load();}
 catch(error){window.alert(error.message||'Unable to update order');card.querySelectorAll('button').forEach(b=>b.disabled=false);button.textContent=old;}
}
$('orders').addEventListener('click',event=>{const button=event.target.closest('[data-status]');if(!button)return;const card=button.closest('[data-order]');if(card)update(button,card.dataset.order,button.dataset.status)});
$('refresh').addEventListener('click',load);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)load()});
load();interval=setInterval(()=>{if(!document.hidden)load()},1500);
window.addEventListener('beforeunload',()=>{if(interval)clearInterval(interval)});
})();