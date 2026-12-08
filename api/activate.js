// /activate/:cardId -> validated here, on the server, before anything renders.
// Activated + published card -> the owner's public profile (this is what a stranger's tap should show).
// Unclaimed card -> onboarding with the card ID. Unknown/disabled/malformed -> invalid-card message.
module.exports=async(req,res)=>{
  const go=l=>{res.statusCode=302;res.setHeader('Location',l);res.setHeader('Cache-Control','no-store');res.end()};
  const id=String(req.query.cardId||'').toUpperCase();
  if(!/^[A-Z0-9]{4,32}$/.test(id))return go('/get-started.html?card_error=1');
  const u=process.env.SUPABASE_URL,k=process.env.SUPABASE_PUBLISHABLE_KEY||process.env.SUPABASE_ANON_KEY;
  if(u&&k){
    try{
      const r=await fetch(u+'/rest/v1/rpc/card_status',{method:'POST',headers:Object.assign({apikey:k,'Content-Type':'application/json'},k.startsWith('sb_')?{}:{Authorization:'Bearer '+k}),body:JSON.stringify({p_card:id}),signal:AbortSignal.timeout(3000)});
      if(r.ok){
        const s=await r.json();
        if(s.state==='not_found'||s.state==='disabled')return go('/get-started.html?card_error=1');
        if(s.state==='active'&&s.published&&s.username)return go('/@'+encodeURIComponent(s.username));
      }
    }catch(e){/* Supabase unreachable: fall through, the app re-checks the card itself */}
  }
  go('/get-started.html?card='+encodeURIComponent(id));
};
