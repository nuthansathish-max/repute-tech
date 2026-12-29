(function(){
  const $=id=>document.getElementById(id);
  const api=async(url,opt={})=>{const r=await fetch('/api'+url,{credentials:'include',headers:{'content-type':'application/json',...(opt.headers||{})},...opt});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'Request failed');return j};
  function addNav(){
    const nav=document.querySelector('.side .nav')||document.querySelector('.nav');
    if(nav){
      let b=nav.querySelector('[data-page="orders"]');
      if(!b){b=document.createElement('button');b.type='button';b.dataset.page='orders';b.textContent='▤ Orders';nav.insertBefore(b,nav.querySelector('[data-page="pricing"]')||null)}
      if(b.dataset.ordersBound!=='1'){b.dataset.ordersBound='1';b.addEventListener('click',e=>{e.preventDefault();showOrders()})}
    }
    const bar=document.querySelector('.mobilebar');
    if(bar){
      let b=bar.querySelector('[data-page="orders"]');
      if(!b){b=document.createElement('button');b.type='button';b.dataset.page='orders';b.textContent='▤ Orders';b.style.minWidth='94px';bar.appendChild(b)}
      if(b.dataset.ordersBound!=='1'){b.dataset.ordersBound='1';b.addEventListener('click',e=>{e.preventDefault();showOrders()})}
    }
  }
  function addAvailability(){
    if($('businessAvailability'))return;
    const main=document.querySelector('main.main');if(!main)return;
    const card=document.createElement('div');card.id='businessAvailability';card.className='card';
    card.style.cssText='margin:0 0 18px;padding:18px 20px;border:2px solid var(--line);position:relative;z-index:2';
    card.innerHTML='<div class="row" style="justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap"><div style="min-width:220px"><div class="section-title" style="margin:0 0 5px;font-size:18px">Business availability</div><div id="businessAvailabilityText" class="sub">Checking your business status…</div></div><button id="businessAvailabilityToggle" class="btn" type="button" style="min-width:150px;font-size:14px;padding:12px 18px">Checking…</button></div>';
    main.insertBefore(card,main.firstElementChild);
    $('businessAvailabilityToggle').addEventListener('click',toggleAvailability);
    loadAvailability();
  }
  async function loadAvailability(){
    addAvailability();
    try{const d=await api('/business/status');renderAvailability(Boolean(d.isOpen));window.reputeBusinessId=d.businessId;ordersFeatureEnabled=d.adminFeatureFlags?.ORDERS!==false}catch(e){if($('businessAvailabilityText'))$('businessAvailabilityText').textContent=e.message||'Unable to load business status'}}
  function renderAvailability(open){
    const text=$('businessAvailabilityText'),btn=$('businessAvailabilityToggle'),card=$('businessAvailability');if(!text||!btn)return;
    text.textContent=open?'OPEN — customers can view your hub and place new orders.':'CLOSED — customers can still view your hub, but new orders are unavailable.';
    text.style.fontWeight='700';text.style.color=open?'var(--good)':'var(--bad)';
    btn.textContent=open?'Turn OFF':'Turn ON';btn.className='btn '+(open?'danger':'');
    btn.setAttribute('aria-label',open?'Turn business off':'Turn business on');
    if(card)card.style.borderColor=open?'#bbf7d0':'#fecaca';
  }
  async function toggleAvailability(){
    const btn=$('businessAvailabilityToggle');if(!btn)return;btn.disabled=true;btn.textContent='Updating…';
    try{const current=await api('/business/status');const d=await api('/business/status',{method:'PATCH',body:JSON.stringify({isOpen:!current.isOpen})});renderAvailability(Boolean(d.isOpen));notify(d.isOpen?'Business is now ON.':'Business is now OFF.');}
    catch(e){notify(e.message||'Unable to update business status');await loadAvailability()}
    finally{btn.disabled=false}
  }
  function notify(msg){if(typeof window.toast==='function')window.toast(msg);else alert(msg)}
  let activeOrderView='orders';
  let latestOrders=[];
  let ordersSignature='';
  let ordersRequest=null;
  let ordersInitialized=false;
  let ordersFeatureEnabled=true;
  function addSection(){
    if($('orders'))return;
    const main=document.querySelector('main.main');if(!main)return;
    const s=document.createElement('section');s.id='orders';s.className='page';
    s.innerHTML='<style>'+
      '#orders .order-tabs{display:flex;gap:10px;flex-wrap:wrap;margin:18px 0 14px}'+
      '#orders .order-tab{border:1px solid #d8e2d6;background:#fbfcf8;color:#405747;border-radius:12px;padding:11px 16px;font-weight:800;cursor:pointer;transition:all .18s ease}'+
      '#orders .order-tab.active{background:#657f69;color:#fff;border-color:#657f69;box-shadow:0 7px 18px rgba(72,101,76,.18)}'+
      '#orders .order-tab .tab-count{display:inline-flex;min-width:22px;height:22px;align-items:center;justify-content:center;margin-left:7px;padding:0 6px;border-radius:99px;background:rgba(255,255,255,.22);font-size:11px}'+
      '#orders .order-card{background:#fff;border:1px solid #e5e9e1;border-radius:17px;padding:16px;margin:12px 0;box-shadow:0 7px 22px rgba(35,52,38,.045)}'+
      '#orders .order-card-head{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap}'+
      '#orders .order-status{display:inline-flex;align-items:center;border-radius:99px;padding:6px 10px;font-size:11px;font-weight:850;letter-spacing:.02em;background:#f2f4ee;color:#536453}'+
      '#orders .order-status.pending{background:#fff4d9;color:#8b6418}'+
      '#orders .order-status.accepted{background:#e7f1e7;color:#45694a}'+
      '#orders .order-status.delivered{background:#e8f0e8;color:#45694a}'+
      '#orders .order-status.cancelled{background:#fcebea;color:#a3463d}'+
      '#orders .preparing-elapsed{display:inline-flex;align-items:center;gap:5px;margin-top:5px;padding:3px 8px;border-radius:999px;background:linear-gradient(135deg,#edf5eb,#e3eee0);border:1px solid #d5e4d1;color:#486b4d;font-size:10px;font-weight:800;letter-spacing:.01em;box-shadow:0 2px 6px rgba(65,100,68,.08)}'+
      '#orders .order-items{display:grid;gap:7px;margin:14px 0;padding:12px 13px;background:#f8faf6;border-radius:12px;color:#354438;font-size:13px}'+
      '#orders .order-actions{display:flex;gap:9px;flex-wrap:wrap;margin-top:14px}'+
      '#orders .order-action{border:0;border-radius:11px;padding:10px 14px;font-weight:800;cursor:pointer}'+
      '#orders .order-action:disabled{opacity:.55;cursor:wait}'+
      '#orders .order-action.send,#orders .order-action.ready{background:#657f69;color:#fff}'+
      '#orders .order-action.decline{background:#fff1ef;color:#a3463d;border:1px solid #f0d0cb}'+
      '#orders .order-empty{padding:30px 18px;text-align:center;background:#f8faf6;border:1px dashed #d5dfd2;border-radius:16px;color:#667568}'+
      '@media(max-width:640px){#orders .order-summary{grid-template-columns:repeat(2,minmax(0,1fr))!important}}'+
      '</style><div class="card order-workspace"><div class="row" style="justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap"><div><div class="section-title">Orders &amp; Kitchen</div><div class="sub">Receive customer orders, send them to the kitchen, and track preparation.</div></div><div class="row" style="gap:8px;align-items:center;flex-wrap:wrap"><label for="kitchenTimerMinutes" class="sub" style="font-weight:750">Kitchen timer</label><select id="kitchenTimerMinutes" class="btn secondary" aria-label="Kitchen countdown duration" style="min-width:116px"><option value="5">5 minutes</option><option value="10" selected>10 minutes</option><option value="15">15 minutes</option><option value="20">20 minutes</option><option value="25">25 minutes</option><option value="30">30 minutes</option><option value="45">45 minutes</option><option value="60">60 minutes</option></select><button class="btn secondary" id="reloadOrders" type="button">Reload</button></div></div><div class="order-tabs" role="tablist" aria-label="Order workspace"><button class="order-tab active" id="ordersTab" type="button" role="tab" aria-selected="true" data-order-view="orders">Orders</button><button class="order-tab" id="kitchenTab" type="button" role="button" aria-label="Open Kitchen Display in a new tab" data-order-view="kitchen">Kitchen Display ↗ <span class="tab-count" id="kitchenQueueCount">0</span></button></div><div id="orderSummary" class="grid order-summary" style="grid-template-columns:repeat(4,1fr);margin:14px 0"></div><div id="ordersList" class="list"></div></div>';
    main.appendChild(s);
    $('reloadOrders').addEventListener('click',loadOrders);
    const timerSelect=$('kitchenTimerMinutes');
    const timerKey=()=>`repute-kitchen-timer-${window.reputeBusinessId||'current'}`;
    const savedTimer=Number(localStorage.getItem(timerKey())||10);timerSelect.value=String([5,10,15,20,25,30,45,60].includes(savedTimer)?savedTimer:10);
    timerSelect.addEventListener('change',()=>{localStorage.setItem(timerKey(),String(Number(timerSelect.value)||10));notify(`Kitchen timer set to ${timerSelect.value} minutes.`)});
    window.addEventListener('storage',event=>{if(event.key===timerKey()&&timerSelect)timerSelect.value=event.newValue||'10'});
    s.querySelectorAll('[data-order-view]').forEach(btn=>btn.addEventListener('click',()=>{if(btn.dataset.orderView==='kitchen'){const tab=window.open('/kitchen-display.html','_blank');if(tab)tab.opener=null;else notify('Allow pop-ups to open Kitchen Display in a new tab.');return;}setOrderView('orders')}));
    $('ordersList').addEventListener('click',e=>{const btn=e.target.closest('[data-next-status]');if(!btn)return;updateOrderStatus(btn.dataset.orderId,btn.dataset.nextStatus,btn)});
  }
  function setOrderView(view){
    activeOrderView=view==='kitchen'?'kitchen':'orders';
    $('ordersTab')?.classList.toggle('active',activeOrderView==='orders');
    $('kitchenTab')?.classList.toggle('active',activeOrderView==='kitchen');
    $('ordersTab')?.setAttribute('aria-selected',String(activeOrderView==='orders'));
    $('kitchenTab')?.setAttribute('aria-selected',String(activeOrderView==='kitchen'));
    renderOrders();
  }
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));
  const money=n=>'₹'+Number(n||0).toFixed(2);
  function updateBadge(n){['ordersBadge','ordersBadgeMobile'].forEach(id=>{const e=$(id);if(e){e.textContent=n;e.style.display=n?'inline-block':'none'}})}
  function statusLabel(status){return status==='PENDING'?'Pending':status==='ACCEPTED'?'In kitchen':status==='PREPARING'?'Preparing':status==='DELIVERED'?'Ready':status==='CANCELLED'?'Declined':status}
  const orderDayKey=value=>{const date=new Date(value);if(Number.isNaN(date.getTime()))return '';return date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0')};
  function withDailyOrderNumbers(orders){
    const sorted=[...orders].sort((a,b)=>new Date(a.createdAt)-new Date(b.createdAt)||String(a.id).localeCompare(String(b.id)));
    const counters=new Map(),numbers=new Map();
    sorted.forEach(order=>{const day=orderDayKey(order.createdAt);if(!day)return;const next=(counters.get(day)||0)+1;counters.set(day,next);numbers.set(String(order.id),next)});
    return orders.map(order=>({...order,dailyOrderNumber:numbers.get(String(order.id))??null}));
  }
  function formatPreparingElapsed(startValue){const start=new Date(startValue).getTime();const elapsed=Math.max(0,Math.floor((Date.now()-(Number.isFinite(start)?start:Date.now()))/1000));const hours=Math.floor(elapsed/3600),minutes=Math.floor((elapsed%3600)/60),seconds=elapsed%60;return hours>0?hours+':'+String(minutes).padStart(2,'0')+':'+String(seconds).padStart(2,'0'):String(minutes).padStart(2,'0')+':'+String(seconds).padStart(2,'0')}
  function updatePreparingTimers(){document.querySelectorAll('#orders [data-preparing-start]').forEach(el=>{el.textContent='⏱ Preparing · '+formatPreparingElapsed(el.dataset.preparingStart)})}
  function renderOrderCard(o,view){
    const status=String(o.status||'PENDING').toUpperCase();
    const kitchen=view==='kitchen';
    const items=(o.items||[]).map(i=>{
      if(kitchen)return '<div><strong>'+esc(i.itemName)+'</strong><span style="float:right;font-weight:800">'+Number(i.quantity||0)+'</span></div>';
      return '<div><strong>'+esc(i.itemName)+'</strong><span style="float:right;font-weight:750">'+Number(i.quantity||0)+' × '+money(i.unitPrice)+' <span style="color:#657568">· '+money(i.lineTotal)+'</span></span></div>';
    }).join('');
    const actions=[];
    if(view==='orders'&&status==='PENDING'){
      actions.push('<button class="order-action send" type="button" data-order-id="'+esc(o.id)+'" data-next-status="ACCEPTED">Send to Kitchen →</button>');
      actions.push('<button class="order-action decline" type="button" data-order-id="'+esc(o.id)+'" data-next-status="CANCELLED">Cancel order</button>');
    }
    if(kitchen&&(status==='ACCEPTED'||status==='PREPARING')){
      if(status==='ACCEPTED')actions.push('<button class="order-action send" type="button" data-order-id="'+esc(o.id)+'" data-next-status="PREPARING">Mark Preparing</button>');
      actions.push('<button class="order-action ready" type="button" data-order-id="'+esc(o.id)+'" data-next-status="DELIVERED">✓ Mark Ready</button>');
      actions.push('<button class="order-action decline" type="button" data-order-id="'+esc(o.id)+'" data-next-status="CANCELLED">Decline order</button>');
    }
    const created=new Date(o.createdAt);
    const dateTime=kitchen
      ? [created.toLocaleDateString(),created.toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})].join(' · ')
      : created.toLocaleString();
    const meta=[dateTime,o.menu?.name||'',!kitchen&&o.notes?'Note: '+o.notes:''].filter(Boolean).map(esc).join(' · ');
    if(kitchen){
      return '<article class="order-card" data-order-id="'+esc(o.id)+'"><div class="order-card-head"><div style="font-size:16px;font-weight:900;color:#293a2d">'+esc(o.dailyOrderNumber?'Order #'+o.dailyOrderNumber:'Order')+'</div></div><div class="order-items">'+(items||'<div>No item details available.</div>')+'</div><div class="sub" style="line-height:1.6">'+meta+'</div>'+(actions.length?'<div class="order-actions">'+actions.join('')+'</div>':'')+'</article>';
    }
    const preparingTimer=status==='PREPARING'?'<div class="preparing-elapsed" data-preparing-start="'+esc(o.updatedAt||o.createdAt)+'">⏱ Preparing · '+formatPreparingElapsed(o.updatedAt||o.createdAt)+'</div>':'';
    return '<article class="order-card" data-order-id="'+esc(o.id)+'"><div class="order-card-head"><div><div style="font-size:16px;font-weight:900;color:#293a2d">'+esc(o.dailyOrderNumber?'Order #'+o.dailyOrderNumber:'Order')+'</div><div class="sub" style="margin-top:5px">'+esc(o.customerName)+(o.customerPhone?' · '+esc(o.customerPhone):'')+'</div></div><div style="display:flex;flex-direction:column;align-items:flex-end"><span class="order-status '+status.toLowerCase()+'">'+esc(statusLabel(status))+'</span>'+preparingTimer+'</div></div><div class="order-items">'+(items||'<div>No item details available.</div>')+'</div><div class="sub" style="line-height:1.6">'+meta+'</div><div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-top:12px"><span class="sub">Pay at store</span><strong style="font-size:19px;color:#293a2d">'+money(o.total)+'</strong></div>'+(actions.length?'<div class="order-actions">'+actions.join('')+'</div>':'')+'</article>';
  }
  function renderOrders(){
    const list=$('ordersList'),summary=$('orderSummary');if(!list||!summary)return;
    const counts={PENDING:0,ACCEPTED:0,PREPARING:0,DELIVERED:0,CANCELLED:0};
    latestOrders.forEach(o=>{counts[o.status]=(counts[o.status]||0)+1});
    updateBadge(counts.PENDING);
    const kitchenCount=(counts.ACCEPTED||0)+(counts.PREPARING||0);
    if($('kitchenQueueCount'))$('kitchenQueueCount').textContent=kitchenCount;
    summary.innerHTML='<div class="card"><div class="label">New orders</div><div class="value">'+counts.PENDING+'</div></div><div class="card"><div class="label">In kitchen</div><div class="value">'+counts.ACCEPTED+'</div></div><div class="card"><div class="label">Ready</div><div class="value">'+counts.DELIVERED+'</div></div><div class="card"><div class="label">Declined</div><div class="value">'+counts.CANCELLED+'</div></div>';
    const visible=activeOrderView==='kitchen'?latestOrders.filter(o=>o.status==='ACCEPTED'||o.status==='PREPARING'):latestOrders;
    if(!visible.length){
      list.innerHTML='<div class="order-empty">'+(activeOrderView==='kitchen'?'<div style="font-size:30px;margin-bottom:8px">🍃</div><strong>Kitchen is all clear</strong><div class="sub" style="margin-top:6px">Orders sent from the Orders tab will appear here.</div>':'<strong>No customer orders yet</strong><div class="sub" style="margin-top:6px">New orders from your published menu will appear here.</div>')+'</div>';
      return;
    }
    list.innerHTML=visible.map(o=>renderOrderCard(o,activeOrderView)).join('');
  }
  async function loadOrders(){
    addNav();addSection();
    const list=$('ordersList');if(!list)return;
    if(ordersRequest)return ordersRequest;
    ordersRequest=(async()=>{
      if(!ordersInitialized&&!latestOrders.length)list.innerHTML='<div class="sub">Loading orders…</div>';
      try{
        let businessId=window.reputeBusinessId;
        if(!businessId){
          const businesses=await api('/businesses');
          const context=Array.isArray(businesses)?businesses[0]:null;
          if(!context?.id)throw new Error('No business selected');
          businessId=context.id;
          window.reputeBusinessId=businessId;
          ordersFeatureEnabled=context.adminFeatureFlags?.ORDERS!==false;
        }
        if(!ordersFeatureEnabled){
          latestOrders=[];ordersSignature='';updateBadge(0);
          const section=$('orders');
          if(section){
            document.querySelectorAll('.page').forEach(p=>p.classList.remove('active'));
            section.style.display='';section.classList.add('active');
            section.innerHTML='<section style="width:min(680px,100%);margin:18px auto;background:#fff;border:1px solid #dbe3f0;border-radius:22px;box-shadow:0 18px 45px rgba(15,23,42,.10);overflow:hidden"><div style="padding:24px;background:linear-gradient(135deg,#7f1d1d,#b91c1c);color:#fff"><div style="display:flex;align-items:center;gap:14px"><div style="width:48px;height:48px;border-radius:14px;background:rgba(255,255,255,.14);display:flex;align-items:center;justify-content:center;font-size:23px">🔐</div><div><div style="font-size:20px;font-weight:800">Orders unavailable</div><div style="font-size:13px;color:#d9deea;margin-top:4px">This dashboard is currently disabled for your business</div></div></div></div><div style="padding:24px"><div style="font-size:14px;font-weight:700;color:#334155">This feature has been disabled by the platform administrator.</div><p style="font-size:13px;line-height:1.6;color:#64748b;margin:8px 0 0">Access to Orders is temporarily unavailable for your business. For more details or to request access, please contact customer care.</p><div style="display:inline-flex;margin-top:17px;padding:8px 11px;border-radius:9px;background:#f1f5f9;color:#475569;font-size:12px;font-weight:700">Platform controlled feature</div></div></section>';
            document.querySelectorAll('[data-page]').forEach(b=>b.classList.toggle('active',b.dataset.page==='orders'));
            if($('heading'))$('heading').textContent='Orders';
          }
          return;
        }
        const orders=await api('/businesses/'+encodeURIComponent(businessId)+'/orders');
        const allNumbered=withDailyOrderNumbers(Array.isArray(orders)?orders:[]);
        const terminalRetentionMs=10*60*1000;
        const orderMaxAgeMs=12*60*60*1000;
        const todayKey=orderDayKey(new Date());
        const now=Date.now();
        const nextOrders=allNumbered.filter(order=>{
          const createdAt=new Date(order.createdAt).getTime();
          const createdDay=orderDayKey(order.createdAt);
          // Orders are a daily workspace: never carry yesterday's orders into a new day,
          // and expire any order once it reaches 12 hours old.
          if(!Number.isFinite(createdAt)||createdDay!==todayKey||now-createdAt>=orderMaxAgeMs)return false;
          const status=String(order.status||'').toUpperCase();
          if(status!=='DELIVERED'&&status!=='CANCELLED')return true;
          const terminalAt=new Date(order.updatedAt||order.createdAt).getTime();
          return !Number.isFinite(terminalAt)||now-terminalAt<terminalRetentionMs;
        });
        const nextSignature=JSON.stringify(nextOrders);
        ordersInitialized=true;
        if(nextSignature!==ordersSignature){
          latestOrders=nextOrders;
          ordersSignature=nextSignature;
          renderOrders();
        }
      }catch(e){
        // Keep the last successful order list visible during a temporary network/API failure.
        if(!ordersInitialized&&list)list.innerHTML='<div class="sub">'+esc(e.message||'Unable to load orders')+'</div>';
      }
    })();
    try{return await ordersRequest}finally{ordersRequest=null}
  }
  async function updateOrderStatus(id,status,button){
    if(status==='CANCELLED'&&!confirm(status==='CANCELLED'&&activeOrderView==='kitchen'?'Decline this order? It will be marked as declined in Orders.':'Cancel this order?'))return;
    if(button){button.disabled=true;button.textContent=status==='ACCEPTED'?'Sending…':status==='PREPARING'?'Updating…':status==='DELIVERED'?'Updating…':'Declining…'}
    try{
      await api('/orders/'+encodeURIComponent(id)+'/status',{method:'PATCH',body:JSON.stringify({status})});
      notify(status==='ACCEPTED'?'Order sent to kitchen.':status==='PREPARING'?'Order marked as preparing.':status==='DELIVERED'?'Order marked ready.':'Order declined.');
      await loadOrders();
    }catch(e){notify(e.message||'Unable to update order');await loadOrders()}
  }
  function showOrders(){addNav();addSection();document.querySelectorAll('.page').forEach(p=>p.classList.remove('active'));const section=$('orders');if(section){section.style.display='';section.classList.add('active');section.querySelectorAll(':scope > *').forEach(el=>el.style.display='')}document.querySelectorAll('[data-page]').forEach(b=>b.classList.toggle('active',b.dataset.page==='orders'));if($('heading'))$('heading').textContent='Orders';loadOrders()}
  window.showOrders=showOrders;window.updateOrderStatus=updateOrderStatus;window.reputeOrdersBoot=boot;
  async function allowed(){
    const p=window.businessPermissions||{};
    let role=String(window.businessRole||window.currentUser?.role||'').toUpperCase();
    if(!role){
      try{
        const me=await api('/auth/me');
        role=String(me?.user?.role||'').toUpperCase();
      }catch{}
    }
    if(role==='OWNER'||p.ORDERS===true||window.canBusinessPermission?.('ORDERS')===true)return true;
    return false;
  }
  async function adminOrdersEnabled(){
    try{const d=await api('/business/status');return d.adminFeatureFlags?.ORDERS!==false}catch{return true}
  }
  async function boot(){
    addNav();addSection();setTimeout(()=>loadOrders(),700);
    setInterval(()=>addNav(),3000);
    setInterval(()=>{if($('orders')?.classList.contains('active'))loadOrders()},4000);
    setInterval(()=>{if($('orders')?.classList.contains('active'))updatePreparingTimers()},1000);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
})();
