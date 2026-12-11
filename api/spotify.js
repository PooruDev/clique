// Spotify OAuth + listening data. Secrets and tokens stay on the server.
const crypto=require('crypto');
const SCOPE='user-read-currently-playing user-read-recently-played';
const E=()=>process.env,cache=new Map();
const key=()=>crypto.createHash('sha256').update(E().SPOTIFY_TOKEN_KEY).digest();
const seal=t=>{const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',key(),iv),d=Buffer.concat([c.update(t,'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),d]).toString('base64')};
const open=s=>{const b=Buffer.from(s,'base64'),d=crypto.createDecipheriv('aes-256-gcm',key(),b.subarray(0,12));d.setAuthTag(b.subarray(12,28));return Buffer.concat([d.update(b.subarray(28)),d.final()]).toString('utf8')};
const sign=v=>crypto.createHmac('sha256',key()).update(v).digest('base64url');
async function db(path,o={}){const k=E().SUPABASE_SERVICE_ROLE_KEY;
 const r=await fetch(E().SUPABASE_URL+'/rest/v1/'+path,{...o,headers:{apikey:k,...(k.startsWith('sb_')?{}:{Authorization:'Bearer '+k}),'Content-Type':'application/json',...o.headers}});
 if(!r.ok)throw new Error('db '+r.status);const t=await r.text();return t?JSON.parse(t):null}
async function user(req){const a=req.headers.authorization||'';if(!a.startsWith('Bearer '))return null;
 const r=await fetch(E().SUPABASE_URL+'/auth/v1/user',{headers:{apikey:E().SUPABASE_SERVICE_ROLE_KEY,Authorization:a}});return r.ok?(await r.json()).id:null}
const redirectUri=()=>E().SITE_URL.replace(/\/$/,'')+'/api/spotify';
const tokenCall=p=>fetch('https://accounts.spotify.com/api/token',{method:'POST',headers:{Authorization:'Basic '+Buffer.from(E().SPOTIFY_CLIENT_ID+':'+E().SPOTIFY_CLIENT_SECRET).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(p)});
const save=(uid,j,oldRefresh)=>db('spotify_connections?on_conflict=user_id',{method:'POST',headers:{Prefer:'resolution=merge-duplicates'},body:JSON.stringify({user_id:uid,access_enc:seal(j.access_token),refresh_enc:seal(j.refresh_token||oldRefresh),expires_at:new Date(Date.now()+j.expires_in*1000).toISOString(),updated_at:new Date().toISOString()})});
const drop=uid=>{cache.delete(uid);return db('spotify_connections?user_id=eq.'+uid,{method:'DELETE'})};
async function access(uid,row){
 if(Date.parse(row.expires_at)>Date.now()+60000)return open(row.access_enc);
 const old=open(row.refresh_enc),r=await tokenCall({grant_type:'refresh_token',refresh_token:old}),j=await r.json();
 if(j.error==='invalid_grant'){await drop(uid);return null} // expired (6 months) or revoked
 if(!r.ok)throw new Error('refresh '+r.status);await save(uid,j,old);return j.access_token}
const track=(t,at)=>t&&t.type!=='episode'&&t.name?{id:t.id||t.name,title:t.name,artists:(t.artists||[]).map(a=>a.name),art:t.album?.images?.[1]?.url||t.album?.images?.[0]?.url||'',url:t.external_urls?.spotify||'',playedAt:at||0}:null;
async function listening(uid){
 const rows=await db('spotify_connections?user_id=eq.'+uid+'&select=*');
 if(!rows.length){cache.delete(uid);return{state:'not_connected'}}
 const hit=cache.get(uid);if(hit&&Date.now()-hit.at<20000)return hit.v;
 const tok=await access(uid,rows[0]);if(!tok)return{state:'expired'};
 const get=p=>fetch('https://api.spotify.com/v1/me/player/'+p,{headers:{Authorization:'Bearer '+tok}});
 const [c,h]=await Promise.all([get('currently-playing'),get('recently-played?limit=6')]);
 if(!h.ok||!c.ok)return{state:'unavailable',code:h.ok?c.status:h.status};
 const cur=c.status===204?null:await c.json(),now=track(cur?.item);
 const v={state:'connected',nowPlaying:now,playing:!!(now&&cur.is_playing),recent:(await h.json()).items.map(i=>track(i.track,Date.parse(i.played_at))).filter(Boolean).sort((a,b)=>b.playedAt-a.playedAt)};
 cache.set(uid,{at:Date.now(),v});return v}
module.exports=async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 const send=(c,b)=>{res.statusCode=c;res.setHeader('Content-Type','application/json');res.end(JSON.stringify(b))};
 const go=s=>{res.statusCode=302;res.setHeader('Location','/index.html?spotify='+s);res.end()};
 const q=req.query,action=q.action;
 try{
  if(['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','SPOTIFY_CLIENT_ID','SPOTIFY_CLIENT_SECRET','SPOTIFY_TOKEN_KEY','SITE_URL'].some(n=>!E()[n]))return send(503,{state:'unconfigured'});
  if(!action&&q.state){ // OAuth callback
   const [uid,exp,mac]=String(q.state).split('.'),nonce=/(?:^|; )sp_n=([\w-]+)/.exec(req.headers.cookie||'')?.[1];
   const good=Buffer.from(sign(uid+'.'+exp+'.'+nonce)),got=Buffer.from(mac||'');
   res.setHeader('Set-Cookie','sp_n=; Path=/api/spotify; Max-Age=0');
   if(!nonce||good.length!==got.length||!crypto.timingSafeEqual(good,got)||Date.now()>+exp)return go('failed');
   if(!q.code)return go('cancelled');
   const r=await tokenCall({grant_type:'authorization_code',code:q.code,redirect_uri:redirectUri()}),j=await r.json();
   if(!r.ok||!j.refresh_token)return go('failed');
   // Development Mode rejects accounts that are not allowlisted
   const me=await fetch('https://api.spotify.com/v1/me',{headers:{Authorization:'Bearer '+j.access_token}});
   if(!me.ok)return go(me.status===403?'notallowed':'failed');
   await save(uid,j);cache.delete(uid);return go('connected')}
  if(action==='public'){ // visitors: published profile AND explicit opt-in only
   const u=String(q.u||'');if(!/^[a-z0-9._]{3,20}$/.test(u))return send(400,{state:'hidden'});
   const p=(await db('profiles?username=eq.'+u+'&published=is.true&select=user_id'))[0];
   const s=p&&(await db('profile_data?user_id=eq.'+p.user_id+'&key=eq.clique.settings.v1&select=value'))[0]?.value;
   if(s?.music!==true)return send(200,{state:'hidden'});
   const v=await listening(p.user_id);if(v.state!=='connected')return send(200,{state:'hidden'});
   const nowOn=s.musicNow!==false;
   return send(200,{state:'connected',nowPlaying:nowOn?v.nowPlaying:null,playing:nowOn&&v.playing,recent:s.musicRecent!==false?v.recent:[]})}
  const uid=await user(req);if(!uid)return send(401,{state:'signed_out'});
  if(action==='me')return send(200,await listening(uid));
  if(req.method!=='POST')return send(405,{});
  if(action==='disconnect'){await drop(uid);return send(200,{state:'not_connected'})}
  if(action==='start'){const nonce=crypto.randomBytes(16).toString('base64url'),exp=Date.now()+600000;
   res.setHeader('Set-Cookie',`sp_n=${nonce}; Path=/api/spotify; Max-Age=600; HttpOnly; Secure; SameSite=Lax`);
   return send(200,{url:'https://accounts.spotify.com/authorize?'+new URLSearchParams({response_type:'code',client_id:E().SPOTIFY_CLIENT_ID,scope:SCOPE,redirect_uri:redirectUri(),state:uid+'.'+exp+'.'+sign(uid+'.'+exp+'.'+nonce),show_dialog:'true'})})}
  send(404,{})
 }catch(e){console.error('spotify:',e.message);if(!action&&q.state)return go('failed');send(502,{state:'unavailable'})}
};
