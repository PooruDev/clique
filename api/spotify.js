// Spotify OAuth + listening data. Secrets and tokens stay on the server.
const crypto=require('crypto');
// Read-only listening activity. CLIQUE never plays, controls or changes anything on Spotify, so only these three read scopes are requested.
const SCOPES=['user-read-currently-playing','user-read-recently-played','user-read-playback-state'],SCOPE=SCOPES.join(' ');
const REQUIRED=['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','SPOTIFY_CLIENT_ID','SPOTIFY_CLIENT_SECRET','SPOTIFY_TOKEN_KEY','SITE_URL'];
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const E=()=>process.env,cache=new Map(),hits=new Map(),TTL=20000;
const http=(u,o={})=>fetch(u,{...o,signal:AbortSignal.timeout(8000)}); // no upstream call may hang the function
const key=()=>crypto.createHash('sha256').update(E().SPOTIFY_TOKEN_KEY).digest();
const skey=()=>crypto.createHash('sha256').update('clique-spotify-state:'+E().SPOTIFY_TOKEN_KEY).digest(); // separate key for state signing
const seal=t=>{const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',key(),iv),d=Buffer.concat([c.update(t,'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),d]).toString('base64')};
const open=s=>{const b=Buffer.from(s,'base64'),d=crypto.createDecipheriv('aes-256-gcm',key(),b.subarray(0,12));d.setAuthTag(b.subarray(12,28));return Buffer.concat([d.update(b.subarray(28)),d.final()]).toString('utf8')};
const sign=v=>crypto.createHmac('sha256',skey()).update(v).digest('base64url');
async function db(path,o={}){const k=E().SUPABASE_SERVICE_ROLE_KEY;
 const r=await http(E().SUPABASE_URL+'/rest/v1/'+path,{...o,headers:{apikey:k,...(k.startsWith('sb_')?{}:{Authorization:'Bearer '+k}),'Content-Type':'application/json',...o.headers}});
 if(!r.ok)throw new Error('db '+r.status);const t=await r.text();return t?JSON.parse(t):null}
// Verify the caller's session with Supabase. The public (publishable/anon) key is enough here; the service-role key is only a last-resort fallback.
async function user(req){const a=req.headers.authorization||'';if(!/^Bearer \S+$/.test(a))return null;
 const k=E().SUPABASE_PUBLISHABLE_KEY||E().SUPABASE_ANON_KEY||E().SUPABASE_SERVICE_ROLE_KEY;
 const r=await http(E().SUPABASE_URL+'/auth/v1/user',{headers:{apikey:k,Authorization:a}});
 if(r.status>=500)throw new Error('auth '+r.status);
 if(!r.ok)return null;const id=(await r.json()).id;return UUID.test(id||'')?id:null}
const redirectUri=()=>E().SITE_URL.replace(/\/$/,'')+'/api/spotify';
const tokenCall=p=>http('https://accounts.spotify.com/api/token',{method:'POST',headers:{Authorization:'Basic '+Buffer.from(E().SPOTIFY_CLIENT_ID+':'+E().SPOTIFY_CLIENT_SECRET).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(p)});
const rowOf=(j,old)=>({access_enc:seal(j.access_token),refresh_enc:seal(j.refresh_token||old),expires_at:new Date(Date.now()+(j.expires_in||3600)*1000).toISOString(),updated_at:new Date().toISOString()});
// New connection (callback only): insert or replace.
const connect=(uid,j)=>db('spotify_connections?on_conflict=user_id',{method:'POST',headers:{Prefer:'resolution=merge-duplicates'},body:JSON.stringify({user_id:uid,...rowOf(j)})});
// Token refresh: UPDATE only. An upsert here could re-create a row that Disconnect just deleted.
const rotate=(uid,j,old)=>db('spotify_connections?user_id=eq.'+uid,{method:'PATCH',body:JSON.stringify(rowOf(j,old))});
const drop=uid=>{cache.delete(uid);return db('spotify_connections?user_id=eq.'+uid,{method:'DELETE'})};
async function access(uid,row){
 let old;
 try{
  if(Date.parse(row.expires_at)>Date.now()+60000)return open(row.access_enc);
  old=open(row.refresh_enc);
 }catch(e){ // stored tokens can't be decrypted (SPOTIFY_TOKEN_KEY changed or the row is corrupt): treat as an expired connection so the user can reconnect
  await drop(uid);return null}
 const r=await tokenCall({grant_type:'refresh_token',refresh_token:old}),j=await r.json();
 if(j.error==='invalid_grant'){
  // A parallel request may have just rotated the token (or the user disconnected): look again before deciding the grant is dead.
  const now=(await db('spotify_connections?user_id=eq.'+uid+'&select=*'))[0];
  if(!now)return null;
  if(now.refresh_enc!==row.refresh_enc)return open(now.access_enc);
  await drop(uid);return null} // genuinely expired (6 months) or revoked in Spotify
 if(!r.ok||!j.access_token)throw new Error('refresh '+r.status);
 await rotate(uid,j,old);return j.access_token}
const track=(t,at)=>t&&t.type!=='episode'&&t.name?{id:t.id||t.name,title:t.name,artists:(t.artists||[]).map(a=>a.name),art:t.album?.images?.[1]?.url||t.album?.images?.[0]?.url||'',url:t.external_urls?.spotify||'',playedAt:at||0}:null;
const hold=(uid,v,secs)=>{cache.set(uid,{at:Date.now()-TTL+secs*1000,v});return v};
async function listening(uid){
 const rows=await db('spotify_connections?user_id=eq.'+uid+'&select=*'); // always checked first, so Disconnect takes effect on every instance at once
 if(!rows.length){cache.delete(uid);return{state:'not_connected'}}
 const hit=cache.get(uid);if(hit&&Date.now()-hit.at<TTL)return hit.v;
 if(cache.size>500)cache.clear();
 const tok=await access(uid,rows[0]);if(!tok)return{state:'expired'};
 const get=p=>http('https://api.spotify.com/v1/me/player/'+p,{headers:{Authorization:'Bearer '+tok}});
 const [c,h]=await Promise.all([get('currently-playing'),get('recently-played?limit=6')]);
 if(c.status===429||h.status===429){ // honour Spotify's rate limit instead of hammering it
  const w=Math.min(60,Math.max(5,+(c.headers.get('retry-after')||h.headers.get('retry-after'))||30));
  return hold(uid,{state:'unavailable'},w)}
 if(c.status===401||h.status===401){ // access token revoked early: force a refresh on the next request
  await db('spotify_connections?user_id=eq.'+uid,{method:'PATCH',body:JSON.stringify({expires_at:new Date(0).toISOString()})});
  return hold(uid,{state:'unavailable'},3)}
 if(c.status===403||h.status===403)return hold(uid,{state:'expired'},10); // scopes missing or access withdrawn: the user has to connect again
 if(!h.ok||!c.ok)return hold(uid,{state:'unavailable'},10);
 const cur=c.status===204?null:await c.json(),now=track(cur?.item);
 const v={state:'connected',nowPlaying:now,playing:!!(now&&cur.is_playing),recent:(await h.json()).items.map(i=>track(i.track,Date.parse(i.played_at))).filter(Boolean).sort((a,b)=>b.playedAt-a.playedAt)};
 cache.set(uid,{at:Date.now(),v});return v}
// Best-effort per-instance limiter (serverless instances do not share memory). Add Vercel WAF / a shared store for a hard limit.
function limited(k,max){const t=Date.now(),e=hits.get(k);
 if(hits.size>5000)for(const[x,v]of hits)if(t-v.t>60000)hits.delete(x);
 if(!e||t-e.t>60000){hits.set(k,{t,n:1});return 0}
 return ++e.n>max?Math.max(1,Math.ceil((60000-(t-e.t))/1000)):0}
const ipOf=req=>String(req.headers['x-forwarded-for']||req.socket?.remoteAddress||'?').split(',')[0].trim();
module.exports=async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 const send=(c,b)=>{res.statusCode=c;res.setHeader('Content-Type','application/json');res.end(JSON.stringify(b))};
 const go=s=>{res.statusCode=302;res.setHeader('Location','/index.html?spotify='+s);res.end()};
 const slow=w=>{res.setHeader('Retry-After',String(w));return send(429,{state:'unavailable'})};
 const q=req.query||{},action=q.action;
 try{
  const bad=REQUIRED.filter(n=>!E()[n]);
  if(E().SITE_URL&&!/^https:\/\/[^\s\/?#]+\/?$/.test(E().SITE_URL))bad.push('SITE_URL (must be https://your-domain, no path)');
  if(E().SPOTIFY_TOKEN_KEY&&E().SPOTIFY_TOKEN_KEY.length<32)bad.push('SPOTIFY_TOKEN_KEY (use at least 32 random characters)');
  if(bad.length){console.error('spotify: not configured. Missing or invalid env vars:',bad.join(', '));return send(503,{state:'unconfigured'})} // names only, never values
  if(!action&&q.state){ // OAuth callback
   let w=limited('cb:'+ipOf(req),20);if(w)return go('failed');
   const [uid,exp,mac]=String(q.state).split('.'),nonce=/(?:^|; )sp_n=([\w-]+)/.exec(req.headers.cookie||'')?.[1];
   res.setHeader('Set-Cookie','sp_n=; Path=/api/spotify; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
   if(!UUID.test(uid||'')||!nonce||!mac)return go('failed');
   const good=Buffer.from(sign(uid+'.'+exp+'.'+nonce)),got=Buffer.from(mac);
   if(good.length!==got.length||!crypto.timingSafeEqual(good,got)||!(Date.now()<=+exp))return go('failed');
   if(!q.code)return go('cancelled');
   const r=await tokenCall({grant_type:'authorization_code',code:String(q.code),redirect_uri:redirectUri()}),j=await r.json();
   if(!r.ok||!j.refresh_token||!j.access_token)return go('failed');
   // The token response lists what Spotify actually granted. Store nothing unless it is exactly what CLIQUE asked for.
   if(typeof j.scope==='string'){const g=j.scope.split(/\s+/).filter(Boolean);if(SCOPES.some(x=>!g.includes(x))||g.some(x=>!SCOPES.includes(x)))return go('failed')}
   // Development Mode rejects accounts that are not allowlisted
   const me=await http('https://api.spotify.com/v1/me',{headers:{Authorization:'Bearer '+j.access_token}});
   if(!me.ok)return go(me.status===403?'notallowed':'failed');
   await connect(uid,j);cache.delete(uid);return go('connected')}
  if(action==='public'){ // visitors: published profile AND explicit opt-in only
   const w=limited('pub:'+ipOf(req),60);if(w)return slow(w);
   const u=String(q.u||'');if(!/^[a-z0-9._]{3,20}$/.test(u))return send(400,{state:'hidden'});
   const p=(await db('profiles?username=eq.'+u+'&published=is.true&select=user_id'))[0];
   const s=p&&(await db('profile_data?user_id=eq.'+p.user_id+'&key=eq.clique.settings.v1&select=value'))[0]?.value;
   // short edge cache: absorbs floods before they reach Spotify or the database
   res.setHeader('Cache-Control','public, max-age=0, s-maxage=15');
   // same keys and defaults as the app (legacy "spotify*" names still honoured); anything unclear stays hidden
   if(!s||(s.music??s.spotify)!==true)return send(200,{state:'hidden'});
   const nowOn=(s.musicNow??s.spotifyNow)!==false,recOn=(s.musicRecent??s.spotifyRecent)!==false;
   if(!nowOn&&!recOn)return send(200,{state:'hidden'});
   const v=await listening(p.user_id);if(v.state!=='connected')return send(200,{state:'hidden'});
   return send(200,{state:'connected',nowPlaying:nowOn?v.nowPlaying:null,playing:nowOn&&v.playing,recent:recOn?v.recent:[]})}
  const uid=await user(req);if(!uid)return send(401,{state:'signed_out'});
  const w=limited(action+':'+uid,action==='me'?30:10);if(w)return slow(w);
  if(action==='me')return send(200,await listening(uid));
  if(req.method!=='POST')return send(405,{});
  if(action==='disconnect'){await drop(uid);return send(200,{state:'not_connected'})}
  if(action==='start'){const nonce=crypto.randomBytes(16).toString('base64url'),exp=Date.now()+600000;
   res.setHeader('Set-Cookie',`sp_n=${nonce}; Path=/api/spotify; Max-Age=600; HttpOnly; Secure; SameSite=Lax`);
   return send(200,{url:'https://accounts.spotify.com/authorize?'+new URLSearchParams({response_type:'code',client_id:E().SPOTIFY_CLIENT_ID,scope:SCOPE,redirect_uri:redirectUri(),state:uid+'.'+exp+'.'+sign(uid+'.'+exp+'.'+nonce),show_dialog:'true'})})}
  send(404,{})
 }catch(e){console.error('spotify:',e.name,e.message);res.setHeader('Cache-Control','no-store');if(!action&&q.state)return go('failed');send(502,{state:'unavailable'})}
};
