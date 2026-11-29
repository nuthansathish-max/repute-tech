(()=>{
  const style=document.createElement('style');
  style.textContent='
  #rtNotifBtn{position:relative;flex:0 0 42px;min-width:42px;width:42px;height:40px;margin-right:10px!important;padding:8px;display:inline-flex!important;align-items:center;justify-content:center;background:linear-gradient(180deg,#fff9e8,#fff0c6)!important;color:#956400!important;border:1px solid #edcf7b!important;box-shadow:0 3px 10px rgba(160,112,12,.13);border-radius:11px;cursor:pointer;transition:all .18s ease}
  #rtNotifBtn:hover{transform:translateY(-1px);box-shadow:0 5px 14px rgba(160,112,12,.2);border-color:#d7ad45!important}
  #rtNotifBtn:focus-visible{outline:2px solid #c99720;outline-offset:3px}
  #rtNotifBadge{position:absolute;top:-6px;right:-6px;min-width:19px;height:19px;padding:0 5px;border:2px solid #fff;border-radius:99px;background:#dc2626;color:#fff;font-size:10px;line-height:15px;font-weight:800;text-align:center;display:none}
  .rtNotifPanel{position:fixed;right:20px;top:84px;width:min(430px,calc(100vw - 28px));max-height:min(650px,calc(100vh - 108px));background:#fff;border:1px solid #e8eaf0;border-radius:20px;box-shadow:0 24px 70px rgba(16,24,40,.24);z-index:10001;display:none;overflow:hidden;color:#172033}
  .rtNotifHead{padding:19px 19px 15px;background:linear-gradient(135deg,#fffaf0 0%,#fff 70%);border-bottom:1px solid #edf0f4}
  .rtNotifHeadTop{display:flex;align-items:center;justify-content:space-between;gap:12px}
  .rtNotifHeading{display:flex;align-items:center;gap:10px}
  .rtNotifBellMark{width:38px;height:38px;display:grid;place-items:center;border-radius:12px;background:#fff0c8;color:#9a6700;font-size:18px}
  .rtNotifTitle{font-size:16px;font-weight:800;letter-spacing:-.3px}
  .rtNotifSubtitle{margin:3px 0 0 48px;color:#7b8495;font-size:11px}
  .rtNotifHeadActions{display:flex;align-items:center;gap:7px}
  .rtNotifHeadActions button{border:0;cursor:pointer;font:inherit}
  #rtNotifReadAll{padding:8px 10px;border-radius:9px;background:#fff;color:#8a620c;border:1px solid #f0dfb8;font-size:11px;font-weight:700}
  #rtNotifClose{width:31px;height:31px;border-radius:9px;background:#f1f3f6;color:#667085;font-size:17px;line-height:1}
  .rtNotifToolbar{display:flex;align-items:center;justify-content:space-between;padding:12px 18px 10px;background:#fff}
  .rtNotifFilters{display:flex;gap:6px}
  .rtNotifFilter{padding:7px 12px;border:0;border-radius:20px;background:transparent;color:#7b8495;font-size:11px;font-weight:700;cursor:pointer}
  .rtNotifFilter.active{background:#fdf3d9;color:#8a620c}
  .rtNotifSummary{font-size:10px;color:#98a2b3}
  .rtNotifList{overflow:auto;max-height:min(450px,calc(100vh - 270px));padding:2px 12px 12px}
  .rtNotifItem{position:relative;display:flex;gap:12px;padding:13px 12px;margin:5px 0;border:1px solid #eef0f4;border-radius:13px;background:#fff;cursor:pointer;transition:all .15s ease}
  .rtNotifItem:hover{background:#fbfcff;border-color:#dfe4ee;transform:translateY(-1px)}
  .rtNotifItem.unread{background:#fffdf7;border-color:#f1e4c5}
  .rtNotifIcon{width:38px;height:38px;border-radius:12px;background:#f1f3ff;color:#5146e5;display:grid;place-items:center;flex:0 0 38px;font-size:16px}
  .rtNotifItem.unread .rtNotifIcon{background:#fff0c8;color:#986900}
  .rtNotifBody{min-width:0;flex:1}
  .rtNotifItemTitle{display:flex;align-items:center;gap:7px;font-size:12px;font-weight:800;color:#20283a;margin:1px 0 4px}
  .rtNotifUnreadDot{width:7px;height:7px;border-radius:50%;background:#d59a18;display:inline-block;flex:0 0 7px}
  .rtNotifMsg{font-size:11px;color:#667085;line-height:1.5;overflow-wrap:anywhere}
  .rtNotifTime{font-size:10px;color:#98a2b3;margin-top:7px}
  .rtNotifEmpty{margin:8px 0;padding:34px 18px;text-align:center;border:1px dashed #e3e7ee;border-radius:14px;background:#fbfcfe;color:#667085}
  .rtNotifEmptyIcon{font-size:25px;margin-bottom:8px}
  .rtNotifEmptyTitle{font-size:13px;font-weight:800;color:#344054;margin-bottom:4px}
  .rtNotifEmptyText{font-size:11px;line-height:1.5}
  .rtNotifFoot{padding:10px 17px;border-top:1px solid #eef0f4;background:#fbfcfe;color:#98a2b3;font-size:10px;text-align:center}
  @media(max-width:700px){#rtNotifBtn{margin-right:9px!important}.rtNotifPanel{right:10px;top:74px;width:calc(100vw - 20px);max-height:calc(100vh - 100px);border-radius:17px}.rtNotifList{max-height:calc(100vh - 265px)}.rtNotifHead{padding:15px}.rtNotifToolbar{padding:10px 14px}.rtNotifFoot{padding:9px}}
  ';
  document.head.appendChild(style);
  function init(){
    if(document.getElementById('rtNotifBtn'))return;
    const availability=document.querySelector('#businessAvailability');
    if(!availability||!availability.parentElement)return;
    const btn=document.createElement('button');btn.id='rtNotifBtn';btn.type='button';btn.title='Notifications';btn.setAttribute('aria-label','Open notifications');btn.setAttribute('aria-expanded','false');
    btn.innerHTML='🔔<span id="rtNotifBadge">0</span>';
    availability.parentElement.insertBefore(btn,availability);
    const panel=document.createElement('section');panel.className='rtNotifPanel';panel.setAttribute('aria-label','Business notifications');
    panel.innerHTML='<div class="rtNotifHead"><div class="rtNotifHeadTop"><div class="rtNotifHeading"><div class="rtNotifBellMark">🔔</div><div class="rtNotifTitle">Notifications</div></div><div class="rtNotifHeadActions"><button id="rtNotifReadAll" type="button">Mark all read</button><button id="rtNotifClose" type="button" aria-label="Close">×</button></div></div><div class="rtNotifSubtitle">Important updates for your business</div></div><div class="rtNotifToolbar"><div class="rtNotifFilters"><button class="rtNotifFilter active" data-filter="all" type="button">All</button><button class="rtNotifFilter" data-filter="unread" type="button">Unread</button></div><div class="rtNotifSummary" id="rtNotifSummary">Latest updates</div></div><div id="rtNotifList" class="rtNotifList"></div><div class="rtNotifFoot">You’re viewing updates for this business</div>';
    document.body.appendChild(panel);
    const badge=document.getElementById('rtNotifBadge'),list=document.getElementById('rtNotifList'),summary=document.getElementById('rtNotifSummary');
    let notifications=[],filter='all';
    const icons={ORDER_NEW:'🛒',ORDER_ACCEPTED:'✅',ORDER_DELIVERED:'🍽️',ORDER_CANCELLED:'❌',REVIEW:'⭐',PLAN:'💳',SYSTEM:'⚙️',TEST:'🔔',OFFER:'🎁'};
    const icon=t=>icons[String(t||'').toUpperCase()]||'🔔';
    const ago=d=>{const s=Math.max(0,Math.floor((Date.now()-new Date(d).getTime())/1000));if(s<60)return 'Just now';const m=Math.floor(s/60);if(m<60)return m+' min ago';const h=Math.floor(m/60);if(h<24)return h+' hr ago';const days=Math.floor(h/24);return days+' day'+(days===1?'':'s')+' ago'};
    const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));
    function render(){
      const unread=notifications.filter(n=>!n.readAt).length;
      const shown=filter==='unread'?notifications.filter(n=>!n.readAt):notifications;
      summary.textContent=filter==='unread'?unread+' unread':notifications.length+' recent';
      document.querySelectorAll('.rtNotifFilter').forEach(b=>b.classList.toggle('active',b.dataset.filter===filter));
      if(!shown.length){list.innerHTML=filter==='unread'?'<div class="rtNotifEmpty"><div class="rtNotifEmptyIcon">✨</div><div class="rtNotifEmptyTitle">All caught up</div><div class="rtNotifEmptyText">You have no unread notifications right now.</div></div>':'<div class="rtNotifEmpty"><div class="rtNotifEmptyIcon">🔔</div><div class="rtNotifEmptyTitle">No notifications yet</div><div class="rtNotifEmptyText">When there’s an update about your business, you’ll find it here.</div></div>';return}
      list.innerHTML=shown.map(n=>'<article class="rtNotifItem '+(n.readAt?'':'unread')+'" data-id="'+esc(n.id)+'"><div class="rtNotifIcon">'+icon(n.type)+'</div><div class="rtNotifBody"><div class="rtNotifItemTitle">'+esc(n.title||'Business update')+(n.readAt?'':'<span class="rtNotifUnreadDot"></span>')+'</div><div class="rtNotifMsg">'+esc(n.message)+'</div><div class="rtNotifTime">'+ago(n.createdAt)+'</div></div></article>').join('');
      list.querySelectorAll('.rtNotifItem.unread').forEach(x=>x.addEventListener('click',async()=>{try{await fetch('/api/notifications/'+encodeURIComponent(x.dataset.id)+'/read',{method:'PATCH'});await load()}catch{}}));
    }
    async function load(){try{const r=await fetch('/api/notifications?limit=30',{cache:'no-store'});if(!r.ok)return;const data=await r.json();notifications=Array.isArray(data.notifications)?data.notifications:[];const unread=Number(data.unread)||0;badge.textContent=unread>99?'99+':String(unread);badge.style.display=unread?'block':'none';render()}catch{}}
    btn.onclick=()=>{const opening=panel.style.display!=='block';panel.style.display=opening?'block':'none';btn.setAttribute('aria-expanded',String(opening));if(opening)load()};
    document.getElementById('rtNotifClose').onclick=()=>{panel.style.display='none';btn.setAttribute('aria-expanded','false')};
    document.getElementById('rtNotifReadAll').onclick=async()=>{try{await fetch('/api/notifications/read-all',{method:'PATCH'});await load()}catch{}};
    panel.querySelectorAll('.rtNotifFilter').forEach(b=>b.addEventListener('click',()=>{filter=b.dataset.filter;render()}));
    document.addEventListener('click',e=>{if(panel.style.display==='block'&&!panel.contains(e.target)&&!btn.contains(e.target)){panel.style.display='none';btn.setAttribute('aria-expanded','false')}});
    document.addEventListener('keydown',e=>{if(e.key==='Escape'&&panel.style.display==='block'){panel.style.display='none';btn.setAttribute('aria-expanded','false')}});
    load();setInterval(load,10000);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();