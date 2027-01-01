import { runWithWorkerDbContext } from './worker-db-context.js';
const INDIA_DATE_FORMAT=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
function dateParts(value){const parts=INDIA_DATE_FORMAT.formatToParts(value);const out={};for(const p of parts)if(p.type!=='literal')out[p.type]=Number(p.value);return out;}
export function trialDaysRemaining(trialEndsAt,now=new Date()){const end=new Date(trialEndsAt);if(Number.isNaN(end.getTime()))return null;if(end<=now)return -1;const a=dateParts(now),b=dateParts(end);return Math.round((Date.UTC(b.year,b.month-1,b.day)-Date.UTC(a.year,a.month-1,a.day))/86400000);}
export function trialReminderFor(days){if(days===4)return {key:'TRIAL_D4',title:'4 days left in your free trial',message:'You have 4 days left in your Repute Tech free trial. Choose a plan now to keep your business workspace running without interruption.'};if(days===2)return {key:'TRIAL_D2',title:'Your free trial ends in 2 days',message:'Your Repute Tech free trial is nearly over. Choose the plan that suits your business so you can continue without interruption.'};if(days===1)return {key:'TRIAL_D1',title:'Your free trial ends tomorrow',message:'Just 1 day remains in your free trial. Select a subscription plan and submit your payment details. Access continues after our team verifies payment.'};if(days===0)return {key:'TRIAL_D0',title:'Your free trial ends today',message:'Your 7-day free trial ends today. Choose a plan and submit your payment details to continue. Your workspace data remains safe.'};if(days<0)return {key:'TRIAL_EXPIRED',title:'Your free trial has ended',message:'Your 7-day free trial has ended. Choose a subscription plan and submit your payment details. Your business access will resume after Repute Tech verifies payment.'};return null;}
async function ensureDeliveryTable(_prisma){
  // Delivery deduplication table is provisioned by the versioned SQL migration.
  return true;
}
async function dispatchTrialRemindersInternal(prisma,now=new Date()){
  await ensureDeliveryTable(prisma);
  const subscriptions=await prisma.subscription.findMany({
    where:{status:'TRIAL',trialEndsAt:{not:null}},
    select:{businessId:true,trialEndsAt:true}
  });
  const businessIds=[...new Set(subscriptions.map(sub=>sub.businessId).filter(Boolean))];
  const ownerMembers=businessIds.length?await prisma.businessMember.findMany({
    where:{businessId:{in:businessIds},role:'OWNER'},
    select:{businessId:true,userId:true}
  }):[];
  const ownersByBusiness=new Map();
  for(const member of ownerMembers){
    if(!member.businessId||!member.userId)continue;
    const owners=ownersByBusiness.get(member.businessId)||[];
    owners.push(member.userId);
    ownersByBusiness.set(member.businessId,owners);
  }
  let sent=0;
  for(const sub of subscriptions){
    const reminder=trialReminderFor(trialDaysRemaining(sub.trialEndsAt,now));
    if(!reminder)continue;
    const owners=[...new Set(ownersByBusiness.get(sub.businessId)||[])];
    if(!owners.length)continue;
    try{
      await prisma.$transaction(async tx=>{
        const claimed=await tx.$queryRawUnsafe(`INSERT INTO "TrialReminderDelivery" ("businessId","reminderKey") VALUES ($1,$2) ON CONFLICT ("businessId","reminderKey") DO NOTHING RETURNING "businessId"`,sub.businessId,reminder.key);
        if(!claimed.length)return;
        await tx.notification.createMany({data:owners.map(userId=>({userId,businessId:sub.businessId,type:'TRIAL_REMINDER',title:reminder.title,message:reminder.message}))});
        sent+=owners.length;
      });
    }catch(e){console.error('Trial reminder dispatch failed for business',sub.businessId,e?.message||e);}
  }
  return {businesses:subscriptions.length,notifications:sent};
}
export function startTrialReminderScheduler({prisma,intervalMinutes=60}){let running=false;const run=async()=>{if(running)return;running=true;try{const result=await dispatchTrialReminders(prisma);if(result.notifications)console.log('Trial reminders dispatched',result);}catch(e){console.error('Trial reminder scheduler failed',e?.message||e);}finally{running=false;}};run();const timer=setInterval(run,Math.max(5,Number(intervalMinutes)||60)*60*1000);timer.unref?.();return {stop:()=>clearInterval(timer),run};}

export function dispatchTrialReminders(prisma, now = new Date()) {
  return runWithWorkerDbContext({
    workerName: 'trial_reminder',
    callback: () => dispatchTrialRemindersInternal(prisma, now)
  });
}
