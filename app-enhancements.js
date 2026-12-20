(() => {
  const API='/api';
  const $=id=>document.getElementById(id);
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));

  async function req(path,opts={}){
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),20000);
    try{
      const options={credentials:'include',...opts,signal:controller.signal,headers:{'Content-Type':'application/json',...(opts.headers||{})}};
      let r;
      try{r=await fetch(API+path,options)}catch(e){
        if(e?.name==='AbortError')throw new Error('Request timed out. Please try again.');
        throw new Error('Network error. Please refresh the page and try again.');
      }
      const raw=await r.text();
      let d={};
      try{d=raw?JSON.parse(raw):{}}catch{d={error:raw||`Server returned ${r.status}`}}
      if(!r.ok){
        const detail=typeof d.error==='string'?d.error:(d.message||`Request failed (${r.status})`);
        throw new Error(detail);
      }
      return d;
    }finally{clearTimeout(timer)}
  }

  async function post(path,body){return req(path,{method:'POST',body:JSON.stringify(body)})}

  async function getBusiness(){
    try{
      const requestedBusinessId=new URLSearchParams(window.location.search).get('businessId')||'';
      const bs=await req(requestedBusinessId?'/businesses?businessId='+encodeURIComponent(requestedBusinessId):'/businesses');
      if(Array.isArray(bs)&&bs.length){
        const rememberedBusinessId=requestedBusinessId||localStorage.getItem('rp_selected_business_id')||'';
        const selected=bs.find(b=>String(b.id)===String(rememberedBusinessId))||bs[0];
        localStorage.setItem('rp_selected_business_id',selected.id);
        window.businessId=selected.id;window.adminFeatureFlags=selected.adminFeatureFlags||{};
        return selected;
      }
    }catch{}
    const status=await req('/business/status');
    if(status?.businessId)return {id:status.businessId,name:status.businessName||'your business',adminFeatureFlags:status.adminFeatureFlags||{}};
    throw new Error('No business found. Please complete business setup.');
  }

  function notify(msg){if(typeof window.toast==='function')window.toast(msg);else alert(msg)}

  async function enhanceBusinessAvailability(){
    const button=$('businessAvailability');
    const main=document.querySelector('main.main');
    if(!button||!main)return;
    let card=$('businessAvailabilityCard');
    if(!card){
      card=document.createElement('div');
      card.id='businessAvailabilityCard';
      card.className='card';
      card.style.cssText='margin:0 0 14px;padding:14px 15px;border:2px solid #d1fae5;position:relative;z-index:2';
      card.innerHTML='<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap"><div><div style="font-weight:700;font-size:14px">Business availability</div><div id="businessAvailabilityText" style="font-size:12px;font-weight:700;margin-top:3px">Checking your business status…</div></div><div id="businessAvailabilityButtonWrap"></div></div>';
      main.insertBefore(card,main.firstElementChild);
      const wrap=$('businessAvailabilityButtonWrap');
      if(wrap)wrap.appendChild(button);
      button.style.margin='0';
      button.style.minWidth='105px';
    }
    const text=$('businessAvailabilityText');
    let current=null;
    const draw=()=>{
      if(text){
        text.textContent=current===true?'OPEN — customers can view your hub and place new orders.':current===false?'CLOSED — customers can still view your hub, but new orders are unavailable.':'Business status unavailable';
        text.style.color=current===true?'var(--good)':'var(--bad)';
      }
      button.textContent=current===true?'Turn OFF':current===false?'Turn ON':'Checking…';
      button.className='btn '+(current===true?'danger':'');
      button.title=current===true?'Click to close the business':'Click to open the business';
    };
    try{
      const d=await req('/business/status');
      current=Boolean(d.isOpen);
      draw();
      if(button.dataset.availabilityReady==='1')return;
      button.dataset.availabilityReady='1';
      button.onclick=async()=>{
        const next=!current;
        button.disabled=true;
        button.textContent=next?'Opening…':'Closing…';
        try{
          const saved=await req('/business/status',{method:'PATCH',body:JSON.stringify({isOpen:next})});
          current=Boolean(saved.isOpen);
          draw();
          notify(current?'Business is now OPEN':'Business is now CLOSED');
        }catch(e){
          draw();
          notify(e.message||'Unable to update business status');
        }finally{button.disabled=false}
      };
    }catch(e){
      if(text)text.textContent='Unable to load business status';
      button.disabled=true;
    }
  }

  const pages=[['dashboard','⌂ Dashboard'],['reviews','★ Reviews'],['ai','✦ AI Assistant'],['qr','▣ Smart QR'],['menu','☰ Digital Menu'],['customers','♙ Customers'],['campaigns','◉ WhatsApp'],['analytics','◒ Analytics'],['orders','▤ Orders'],['pricing','💳 Plans & Pricing'],['staff','👥 Staff Management'],['settings','⚙ Account Settings']];

  function navigate(page){
    if(page==='analytics'&&typeof window.openAnalytics==='function'){window.openAnalytics();return}
    document.querySelectorAll('.page').forEach(x=>x.classList.toggle('active',x.id===page));
    document.querySelectorAll('[data-page]').forEach(x=>x.classList.toggle('active',x.dataset.page===page));
    const labels={dashboard:'Good morning 👋',reviews:'Review inbox',ai:'AI Review Assistant',qr:'Smart QR',menu:'Digital Menu',customers:'Customer CRM',campaigns:'WhatsApp',analytics:'Business analytics',pricing:'Plans & pricing',staff:'Staff Management',settings:'Account Settings',orders:'Orders'};
    if($('heading'))$('heading').textContent=labels[page]||'reputetechs.in';
    if(page==='staff'&&typeof window.loadStaff==='function')setTimeout(window.loadStaff,50);
    window.scrollTo({top:0,behavior:'smooth'});
  }

  function enhanceNavigation(){
    document.querySelectorAll('.side [data-page]').forEach(btn=>{btn.onclick=e=>{e.preventDefault();if(btn.dataset.page==='orders'&&typeof window.showOrders==='function'){window.showOrders();return}navigate(btn.dataset.page)}});
    const bar=document.querySelector('.mobilebar');
    if(bar){
      bar.innerHTML=pages.map(([id,label])=>`<button type="button" data-page="${id}">${label}</button>`).join('');
      bar.style.overflowX='auto';bar.style.justifyContent='flex-start';bar.style.scrollbarWidth='none';bar.style.whiteSpace='nowrap';
      bar.querySelectorAll('button').forEach(b=>{b.style.minWidth='94px';b.addEventListener('click',e=>{if(b.dataset.page==='orders'&&typeof window.showOrders==='function'){e.preventDefault();window.showOrders();return}navigate(b.dataset.page)})});
    }
    if(!$('dashboard')?.classList.contains('active'))navigate('dashboard');
  }

  async function enhanceReviews(){
    const page=$('reviews'),list=$('reviewsList');
    if(!page||!list||page.dataset.reviewActionsReady==='1')return;
    page.dataset.reviewActionsReady='1';
    async function render(){
      const b=await getBusiness();
      const rows=await req(`/businesses/${encodeURIComponent(b.id)}/reviews`);
      list.innerHTML=rows.map(r=>{
        const status=String(r.replyStatus||'').toUpperCase();
        const hasReply=!!String(r.aiReply||'').trim();
        const googlePublished=status==='PUBLISHED'||String(r.replyState||'').toUpperCase()==='PUBLISHED';
        const googleAllowed=window.adminFeatureFlags?.GOOGLE!==false;
        const aiAllowed=window.adminFeatureFlags?.AI!==false;
        let action='';
        if(googlePublished) action='<button class="btn secondary" type="button" disabled>Published to Google</button>';
        else if(status==='APPROVED') action=googleAllowed?`<button class="btn" type="button" data-publish-review="${esc(r.id)}">Publish to Google</button>`:'<button class="btn secondary" type="button" disabled>Google publishing disabled</button>';
        else if(status==='PENDING_APPROVAL'&&hasReply) action=aiAllowed?`<button class="btn" type="button" data-approve-review="${esc(r.id)}">Approve Reply</button>`:'<button class="btn secondary" type="button" disabled>AI feature disabled</button>';
        else if(hasReply) action=aiAllowed?`<button class="btn secondary" type="button" data-approve-review="${esc(r.id)}">Approve Reply</button>`:'<button class="btn secondary" type="button" disabled>AI feature disabled</button>';
        const ai=hasReply?`<div class="reply"><strong>AI reply</strong><div style="margin-top:5px">${esc(r.aiReply)}</div></div>`:'';
        const statusText=googlePublished?'Published to Google':status==='APPROVED'?'Approved — ready to publish':status==='PENDING_APPROVAL'?'Pending approval':(status||'No AI reply yet');
        const rating=Math.max(0,Math.min(5,Number(r.rating)||0));
        const useForAi=aiAllowed?`<button class="btn secondary" type="button" data-use-review="${esc(r.id)}">Use for AI</button>`:'<button class="btn secondary" type="button" disabled>AI feature disabled</button>';
        return `<div class="item"><div class="reviewtop"><b>${esc(r.authorName)}</b><span class="stars">${'★'.repeat(rating)+'☆'.repeat(5-rating)}</span></div><p>${esc(r.text||'No text')}</p><span class="pill">${esc(statusText)}</span><div class="row" style="margin-top:10px;flex-wrap:wrap">${useForAi}${action}</div>${ai}</div>`;
      }).join('')||'<div class="sub">No reviews.</div>';
    }
    list.onclick=async e=>{
      const use=e.target.closest('[data-use-review]');
      const approve=e.target.closest('[data-approve-review]');
      const publish=e.target.closest('[data-publish-review]');
      try{
        if(use){
          const rows=await req(`/businesses/${encodeURIComponent((await getBusiness()).id)}/reviews`);
          const r=rows.find(x=>x.id===use.dataset.useReview);
          if(r){$('aiText').value=r.text||'';navigate('ai')}
          return;
        }
        if(approve){
          const btn=approve;btn.disabled=true;btn.textContent='Approving…';
          await post(`/reviews/${encodeURIComponent(btn.dataset.approveReview)}/approve`,{});
          notify('AI reply approved. It is ready to publish to Google.');
          await render();
          return;
        }
        if(publish){
          const btn=publish;
          if(!window.confirm('Publish this approved reply to Google Business Profile?\n\nThe reply will be posted publicly on Google.'))return;
          btn.disabled=true;btn.textContent='Publishing…';
          await post(`/reviews/${encodeURIComponent(btn.dataset.publishReview)}/publish`,{confirm:true});
          notify('Reply published to Google successfully.');
          await render();
        }
      }catch(e){notify(e.message||'Unable to complete the review action');await render()}
    };
    const reload=$('loadReviews');
    if(reload)reload.onclick=render;
    try{await render()}catch(e){list.innerHTML=`<div class="notice">${esc(e.message)}</div>`}
  }

  async function enhanceAI(){
    const btn=$('aiGenerate'),text=$('aiText'),out=$('aiOutput');if(!btn||!text||!out)return;
    btn.onclick=async()=>{btn.disabled=true;btn.textContent='Generating…';out.style.display='block';out.textContent='Creating your reply…';try{
      const review=text.value.trim();if(!review)throw new Error('Paste a review first');
      const b=await getBusiness();
      const d=await post('/reviews/ai-reply',{text:review,businessId:b.id,businessName:b.name,tone:'WARM',authorName:'Customer',rating:3});
      out.textContent=d.reply||d.text||'No reply was generated.';
    }catch(e){out.textContent=e.message||'Unable to generate reply';}finally{btn.disabled=false;btn.textContent='Generate reply'}};
  }

  async function enhanceQR(){
    const btn=$('createQr'),list=$('qrList');if(!btn||!list)return;
    let activeBusinessId='';
    let cachedRows=[];
    function renderRows(rows){
      const unique=new Map();
      rows.forEach(q=>{if(q?.id)unique.set(q.id,q)});
      cachedRows=Array.from(unique.values());
      list.innerHTML=cachedRows.map(q=>{
        const destination=q.destination?.url||q.qrUrl||`${location.origin}/q/${encodeURIComponent(q.slug)}`;
        const img=q.qrImageUrl||`https://api.qrserver.com/v1/create-qr-code/?size=320x320&data=${encodeURIComponent(destination)}`;
        const hub=q.qrUrl||destination;
        return `<div class="item" data-qr-id="${esc(q.id)}"><b>${esc(q.name)}</b><div class="sub">${esc(q.slug)} · ${q.scanCount||0} scans</div><img src="${img}" alt="QR code" style="width:180px;height:180px;border:1px solid #e6e8ef;border-radius:8px;margin-top:10px"><div class="row" style="margin-top:8px;flex-wrap:wrap"><a class="btn secondary" href="${img}" download="${esc(q.slug)}-qr.png">Download QR</a><a class="btn secondary" href="${hub}" target="_blank" rel="noopener">Customer Hub</a></div></div>`
      }).join('')||'<div class="sub">No QR codes yet.</div>';
    }
    async function render(newlyCreated=[]){
      const b=await getBusiness();
      activeBusinessId=String(b.id);window.businessId=activeBusinessId;
      const rows=await req(`/businesses/${encodeURIComponent(activeBusinessId)}/qr?refresh=${Date.now()}`);
      renderRows([...rows,...newlyCreated]);
    }
    btn.onclick=async()=>{btn.disabled=true;btn.textContent='Creating…';try{
      const b=await getBusiness();
      const business=String(b.id);window.businessId=business;
      const name=$('qrName').value.trim();const slug=$('qrSlug').value.trim().toLowerCase();
      if(!name||!slug)throw new Error('Enter a QR name and slug');
      const created=await post(`/businesses/${encodeURIComponent(business)}/qr`,{name,slug});
      if(!created?.id)throw new Error('The server did not confirm that this QR was saved. Please try again.');
      window.__reputeQrLastMutationAt=Date.now();
      $('qrName').value='';$('qrSlug').value='';
      renderRows([created,...cachedRows]);
      notify('QR created successfully');
      try{await render([created])}catch(refreshError){renderRows([created,...cachedRows]);notify('QR saved. The list refresh failed, but the new QR is shown.')}
    }catch(e){notify(e.message||'Unable to create QR')}finally{btn.disabled=false;btn.textContent='Create QR'}};
    try{await render()}catch(e){list.innerHTML=`<div class="sub">${esc(e.message)}</div>`}
  }

  async function enhanceMenu(){
    const create=$('createMenu'),add=$('addItem'),list=$('menuList'),select=$('menuSelect');if(!create||!add||!list||!select)return;
    async function render(){const b=await getBusiness();const rows=await req(`/businesses/${encodeURIComponent(b.id)}/menus`);list.innerHTML=rows.map(m=>`<div class="item"><b>${esc(m.name)}</b><div class="sub">${m.isPublished?'Published':'Draft'} · ${m.items?.length||0} items</div><div style="margin-top:8px">${(m.items||[]).map(i=>`<div class="sub">• ${esc(i.name)} — ₹${esc(i.price)}${i.category?' · '+esc(i.category):''}</div>`).join('')||'<div class="sub">No items yet.</div>'}</div><button class="btn secondary" type="button" data-edit-menu="${esc(m.id)}" style="margin-top:10px">Edit menu & items</button></div>`).join('')||'<div class="sub">No menus yet.</div>';select.innerHTML=rows.map(m=>`<option value="${m.id}">${esc(m.name)}</option>`).join('')}
    create.onclick=async()=>{create.disabled=true;try{const b=await getBusiness();const name=$('menuName').value.trim();if(!name)throw new Error('Enter a menu name');await post('/menus',{businessId:b.id,name,isPublished:$('menuPublished').checked});notify('Menu created');$('menuName').value='';await render()}catch(e){notify(e.message)}finally{create.disabled=false}};
    add.onclick=async()=>{add.disabled=true;try{if(!select.value)throw new Error('Create a menu first');const name=$('itemName').value.trim();const price=Number($('itemPrice').value);if(!name)throw new Error('Enter an item name');if(!Number.isFinite(price)||price<0)throw new Error('Enter a valid price');await post(`/menus/${encodeURIComponent(select.value)}/items`,{name,price,category:$('itemCategory').value.trim(),description:$('itemDescription').value.trim()});notify('Menu item added');$('itemName').value='';$('itemPrice').value='';$('itemCategory').value='';$('itemDescription').value='';await render()}catch(e){notify(e.message)}finally{add.disabled=false}};
    try{await render()}catch(e){list.innerHTML=`<div class="sub">${esc(e.message)}</div>`}
  }

  async function enhanceCampaigns(){
    const btn=$('createCampaign'),list=$('campaignList');if(!btn||!list)return;
    async function render(){
      const b=await getBusiness();
      const rows=await req(`/businesses/${encodeURIComponent(b.id)}/campaigns`);
      list.innerHTML=rows.map(c=>`<div class="item"><b>${esc(c.name)}</b><div class="sub">${esc(c.status||'CREATED')} · ${c.sentCount||0} sent · ${c.failedCount||0} failed</div><div style="margin-top:6px">${esc(c.message)}</div></div>`).join('')||'<div class="sub">No campaigns yet.</div>';
    }
    btn.onclick=async()=>{btn.disabled=true;btn.textContent='Creating…';try{
      const b=await getBusiness();
      const name=$('campName').value.trim();const message=$('campMessage').value.trim();
      if(!name||!message)throw new Error('Enter campaign name and message');
      await post('/campaigns',{businessId:b.id,name,message});
      $('campName').value='';$('campMessage').value='';
      notify('Campaign created successfully');
      await render();
    }catch(e){notify(e.message||'Unable to create campaign')}finally{btn.disabled=false;btn.textContent='Create campaign'}};
    try{await render()}catch(e){list.innerHTML=`<div class="sub">${esc(e.message)}</div>`}
  }

  async function enhanceWhatsApp(){
    const page=$('campaigns');if(!page||$('waDeliveryBox'))return;
    const box=document.createElement('div');box.id='waDeliveryBox';box.className='card';box.style.marginTop='14px';box.innerHTML=`<div class="section-title">WhatsApp delivery</div><div id="waStatus" class="sub">Checking connection…</div><div id="waCustomers" class="list" style="margin-top:10px;max-height:240px;overflow:auto"></div><div class="row" style="margin-top:10px"><button class="btn secondary" id="waPreview">Preview eligible</button><button class="btn" id="waSend">Send campaign</button></div><div id="waResult" class="reply" style="display:none"></div>`;page.appendChild(box);
    const status=$('waStatus'),customers=$('waCustomers'),result=$('waResult');
    try{
      const b=await getBusiness();
      const s=await req(`/whatsapp/status/${encodeURIComponent(b.id)}`);
      status.textContent=s.configured?'WhatsApp Cloud API configured.':'WhatsApp is in setup mode. Add Meta WhatsApp environment settings before real delivery.';
      const customerRows=await req(`/businesses/${encodeURIComponent(b.id)}/customers`);
      customers.innerHTML=customerRows.map(c=>`<label class="item" style="display:flex;gap:8px;align-items:center"><input type="checkbox" class="wa-customer" value="${esc(c.id)}"><span><b>${esc(c.name||'Customer')}</b><span class="sub"> ${esc(c.phone||'No phone')} · ${c.consents?.some(x=>x.type==='WHATSAPP_MARKETING'&&x.granted)?'marketing consent':'no marketing consent'}</span></span></label>`).join('')||'<div class="sub">No customers available.</div>';
      $('waPreview').onclick=async()=>{try{const ids=[...document.querySelectorAll('.wa-customer:checked')].map(x=>x.value);if(!ids.length)throw new Error('Select customers first');const d=await post('/whatsapp/campaigns/preview',{businessId:b.id,message:$('campMessage').value.trim()||'Preview',customerIds:ids});result.style.display='block';result.textContent=`Eligible: ${d.eligibleCount} · Excluded: ${d.excludedCount}`;}catch(e){notify(e.message)}};
      $('waSend').onclick=async()=>{const send=$('waSend');send.disabled=true;send.textContent='Sending…';try{const ids=[...document.querySelectorAll('.wa-customer:checked')].map(x=>x.value);const name=$('campName').value.trim();const message=$('campMessage').value.trim();if(!name||!message)throw new Error('Enter campaign name and message');if(!ids.length)throw new Error('Select customers first');const d=await post('/whatsapp/campaigns/send',{businessId:b.id,name,message,customerIds:ids});result.style.display='block';result.textContent=`Campaign ${d.campaign.status}. Eligible: ${d.eligibleCount}, sent: ${d.campaign.sentCount}, failed: ${d.campaign.failedCount}.`;notify('Campaign processed');}catch(e){notify(e.message)}finally{send.disabled=false;send.textContent='Send campaign'}};
    }catch(e){status.textContent=e.message||'Unable to load WhatsApp status'}
  }

  async function enhanceAnalytics(){
    const page=$('analytics');if(!page)return;try{const b=await getBusiness();const d=await req(`/businesses/${encodeURIComponent(b.id)}/analytics?days=30`);$('aReviews').textContent=d.totalReviews;$('aQr').textContent=d.totalQrScans??'—';$('aDelivered').textContent=d.messagesDelivered??'—';$('positiveBar').style.width=`${d.totalReviews?Math.round((d.sentiments.positive/d.totalReviews)*100):0}%`;const card=page.querySelector('.card');let extra=$('analyticsExtra');if(!extra){extra=document.createElement('div');extra.id='analyticsExtra';extra.style.marginTop='18px';card.appendChild(extra)}extra.innerHTML=`<div class="section-title">30-day summary</div><div class="sub">Average rating: ${d.averageRating} · Positive: ${d.sentiments.positive} · Neutral: ${d.sentiments.neutral} · Negative: ${d.sentiments.negative}</div><div class="sub" style="margin-top:8px">Top topics: ${d.topTopics?.map(x=>esc(x.topic)+' ('+x.count+')').join(', ')||'None yet'}</div>`}catch(e){}}

  async function enhancePlans(){
    const grid=$('pricingGrid');if(!grid)return;
    const fallback=[
      {code:'STARTER',name:'Starter',price:499,billingInterval:'MONTH',features:['Reviews','AI reply suggestions','Smart QR','Basic analytics']},
      {code:'GROWTH',name:'Growth Pro',price:999,billingInterval:'MONTH',features:['Everything in Starter','Digital menu','Customer CRM','WhatsApp marketing']},
      {code:'PRO',name:'Pro Plus',price:1499,billingInterval:'MONTH',features:['Everything in Growth Pro','Advanced analytics','AI insights','Higher usage limits']},
      {code:'STARTER_YEARLY',name:'Starter Yearly',price:4999,billingInterval:'YEAR',features:['Reviews','AI reply suggestions','Smart QR','Basic analytics']},
      {code:'GROWTH_PRO_YEARLY',name:'Growth Pro Yearly',price:9999,billingInterval:'YEAR',features:['Everything in Starter','Digital menu','Customer CRM','WhatsApp marketing']},
      {code:'PRO_YEARLY',name:'Pro Yearly',price:12999,billingInterval:'YEAR',features:['Everything in Growth Pro','Advanced analytics','AI insights','Higher usage limits']}
    ];
    function draw(data){grid.style.gridTemplateColumns='repeat(auto-fit,minmax(190px,1fr))';grid.innerHTML=data.map(p=>`<div class="card ${p.code==='PRO'?'featured':''}"><div class="section-title">${esc(p.name)}</div><div class="price">₹${esc(p.price)}<small>/${p.billingInterval==='YEAR'?'year':'month'}</small></div><div class="features">${(p.features||[]).map(f=>`<div>✓ ${esc(f)}</div>`).join('')}</div><button class="btn" data-plan-code="${esc(p.code)}">Request plan</button></div>`).join('');grid.querySelectorAll('[data-plan-code]').forEach(btn=>btn.onclick=async()=>{try{await requestPlan(btn.dataset.planCode)}catch(e){notify(e.message)}})}
    try{const d=await req('/plans');draw(Array.isArray(d)&&d.length?d:fallback)}catch{draw(fallback)}
  }

  async function enhancePermissions(){
    try{
      if(!window.businessId){
        const b=await getBusiness();
        window.businessId=b.id;
      }
      const d=await req('/businesses/'+encodeURIComponent(window.businessId)+'/permissions/me');
      window.businessPermissions=d.permissions||{};
      window.businessRole=d.role||window.currentUser?.role||'STAFF';
      const owner=String(window.businessRole).toUpperCase()==='OWNER';

      const pagePermission={
        dashboard:'DASHBOARD', reviews:'REVIEWS', ai:'AI', qr:'QR',
        menu:'MENU', customers:'CUSTOMERS', campaigns:'WHATSAPP',
        analytics:'ANALYTICS', pricing:'PRICING', staff:'STAFF',
        settings:'SETTINGS', orders:'ORDERS'
      };

      const adminFeatureByPermission={REVIEWS:'REVIEWS',AI:'AI',QR:'QR',MENU:'MENU',WHATSAPP:'WHATSAPP',ORDERS:'ORDERS',BILLING:'BILLING'};
      let adminFeatureFlags={};
      try{
        const status=await req('/business/status');
        adminFeatureFlags=status?.adminFeatureFlags&&typeof status.adminFeatureFlags==='object'?status.adminFeatureFlags:{};
      }catch{}
      window.adminFeatureFlags=adminFeatureFlags;
      const googleAllowed=adminFeatureFlags.GOOGLE!==false;
      ['connectGoogle','syncGoogle','settingsGoogle'].forEach(id=>{const el=$(id);if(el)el.style.display=googleAllowed?'':'none'});
      const can=k=>{
        const feature=adminFeatureByPermission[k];
        if(feature&&adminFeatureFlags[feature]===false)return false;
        return owner||window.businessPermissions[k]===true;
      };
      window.canBusinessPermission=can;

      document.querySelectorAll('[data-page]').forEach(el=>{
        const page=String(el.dataset.page||'').toLowerCase();
        const key=pagePermission[page];
        if(key)el.style.display=can(key)?'':'none';
      });

      document.querySelectorAll('[data-business-permission]').forEach(el=>{
        const key=String(el.dataset.businessPermission||'').toUpperCase();
        el.style.display=can(key)?'':'none';
      });

      const billingAllowed=can('BILLING');
      document.querySelectorAll('[data-repute-billing]').forEach(el=>el.style.display=billingAllowed?'':'none');
      document.querySelectorAll('[data-repute-mobile-billing]').forEach(el=>el.style.display=billingAllowed?'':'none');

      if(!owner){
        const active=document.querySelector('.page.active');
        const activePage=active?.id?.toLowerCase();
        const activeKey=pagePermission[activePage];
        if(activeKey&&!can(activeKey)){
          const first=Object.entries(pagePermission).find(([,key])=>can(key));
          if(first)navigate(first[0]);
        }
      }
    }catch(e){}
  }
  window.reputeApplyPermissions=enhancePermissions;

  async function enhance(){
    if(!$('authOverlay')||$('authOverlay').style.display!=='none')return;
    enhanceNavigation();
    enhanceBusinessAvailability();
    if(window.reputeOrdersBoot) window.reputeOrdersBoot();
    await enhancePermissions();
    await Promise.allSettled([enhanceReviews(),enhanceAI(),enhanceQR(),enhanceMenu(),enhanceCampaigns(),enhanceWhatsApp(),enhanceAnalytics(),enhancePlans()]);
  }
  let tries=0;const timer=setInterval(async()=>{if(++tries>40)return;if($('authOverlay')?.style.display==='none'){clearInterval(timer);await enhance()}},500);

  // Admin-only UI requested for individual business owners.
  // This runs in the browser because app-enhancements.js is already a client script.
  function enhanceAdminView(){
    const admin=$('admin');
    if(!admin)return;
    const cards=admin.querySelectorAll('.card');
    cards.forEach(card=>{
      const title=card.querySelector('.section-title')?.textContent?.trim();
      if(title==='Plan catalog' || title==='Pending plan requests')card.remove();
    });
    const label=[...admin.querySelectorAll('.label')].find(x=>x.textContent.trim()==='Businesses');
    if(label)label.textContent='Business';
    const value=$('adminBusinesses');
    if(value){
      getBusiness().then(b=>{value.textContent=b.name||'Business'}).catch(()=>{value.textContent='Business'});
    }
  }

  const adminTimer=setInterval(()=>{
    if($('admin')){enhanceAdminView();clearInterval(adminTimer)}
  },300);
})();
