/* Supabase persistence for the profile: mirrors the app's clique.* localStorage keys to the profile_data table (owner) and
   serves published profiles to visitors. The app code is untouched: it still reads/writes localStorage; this file sits underneath it.
   Owner:   remote wins on load (reloads once if this device differs); local edits are pushed ~1s after the last change.
   Visitor: /@username -> index.html?as=visitor&u=username; the app reads the published data instead of anything on this device. */
(function(){'use strict';
var C=window.CLIQUE_CONFIG||{},KEYS=['clique.profile.v1','clique.settings.v1','clique.note.v1','clique.wallet.v1','clique.accounts.v1','clique.education.v1','clique.space.v6','clique.space.theme.v1','clique.space.themes.v1','clique.notes.v1'];
var qs=location.search,visitor=/[?&]as=visitor\b/.test(qs),um=qs.match(/[?&]u=([a-z0-9._]{3,20})(&|$)/),uname=um&&um[1];
var real=/^https:\/\/[^\s\/]+/i.test(C.supabaseUrl||'')&&String(C.supabaseAnonKey||'').length>=20&&!/YOUR/i.test((C.supabaseUrl||'')+(C.supabaseAnonKey||'')),sb=(real&&window.supabase)?window.supabase.createClient(C.supabaseUrl,C.supabaseAnonKey,{auth:{persistSession:true,detectSessionInUrl:false,flowType:'pkce'}}):null;
var LS=window.localStorage,_get=Storage.prototype.getItem,_set=Storage.prototype.setItem,_rm=Storage.prototype.removeItem;
var isK=function(self,k){return self===LS&&KEYS.indexOf(k)>=0};
function canon(v){if(Array.isArray(v))return'['+v.map(canon).join(',')+']';if(v&&typeof v==='object')return'{'+Object.keys(v).sort().map(function(k){return JSON.stringify(k)+':'+canon(v[k])}).join(',')+'}';return JSON.stringify(v)}
function notFound(){window.stop();document.documentElement.innerHTML='<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CLIQUE</title></head><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#111;color:#f2f2f2;font:600 16px system-ui,sans-serif;text-align:center;padding:24px">This profile isn\u2019t available.</body>'}

if(visitor){
 if(!uname||!sb){notFound();return}
 var PUB=null,fresh=false;
 try{var c=JSON.parse(sessionStorage.getItem('clique.pub:'+uname));if(c&&c.data){PUB=c;fresh=Date.now()-c.ts<60000}}catch(e){}
 /* a visitor never sees or changes this device's own copy of the synced keys */
 Storage.prototype.getItem=function(k){if(isK(this,k)){var d=PUB&&PUB.data[k];if(d==null&&k==='clique.notes.v1')return JSON.stringify({v:1,items:[]});   /* notes are private: never let the app seed its demo notes for a visitor */
  return d==null?null:JSON.stringify(d)}return _get.call(this,k)};
 Storage.prototype.setItem=function(k,v){if(isK(this,k))return;return _set.call(this,k,v)};
 Storage.prototype.removeItem=function(k){if(isK(this,k))return;return _rm.call(this,k)};
 if(!fresh){
  sb.rpc('public_profile',{p_username:uname}).then(function(r){
   if(r.error||!r.data||!r.data.data||!r.data.data['clique.profile.v1'])return notFound();
   sessionStorage.setItem('clique.pub:'+uname,JSON.stringify({ts:Date.now(),data:r.data.data}));location.reload();
  },notFound);
 }
 return;
}
if(!sb||/[?&#](code|error)=/.test(location.search+location.hash)){return}   /* auth callback: index.html is forwarding it to get-started.html */

var uid=null,ready=false,dirty={},timer=0,RL='clique.cloud.rl';
function flush(){clearTimeout(timer);var ks=Object.keys(dirty);if(!ks.length||!uid)return;
 var rows=ks.map(function(k){return{user_id:uid,key:k,value:dirty[k]}});dirty={};
 sb.from('profile_data').upsert(rows,{onConflict:'user_id,key'}).then(function(r){if(r.error)console.warn('CLIQUE sync failed:',r.error.message)})}
Storage.prototype.setItem=function(k,v){_set.call(this,k,v);if(ready&&isK(this,k)){try{dirty[k]=JSON.parse(v)}catch(e){return}clearTimeout(timer);timer=setTimeout(flush,900)}};
document.addEventListener('visibilitychange',function(){if(document.visibilityState==='hidden')flush()});addEventListener('pagehide',flush);
function wipe(){KEYS.concat(['clique.cloud.uid']).forEach(function(k){_rm.call(LS,k)})}
window.cliqueCloud={token:function(){return sb.auth.getSession().then(function(r){return r.data.session&&r.data.session.access_token})},signOut:function(){flush();return sb.auth.signOut().catch(function(){}).then(function(){wipe();Object.keys(LS).forEach(function(k){if(k.indexOf('sb-')===0)_rm.call(LS,k)})})}};

window.__cliqueSync=sb.auth.getSession().then(function(r){
 var s=r.data&&r.data.session;if(!s){if(!r.error){_rm.call(LS,'clique.session');location.replace('get-started.html')}return}uid=s.user.id;
 var prev=_get.call(LS,'clique.cloud.uid'),changed=false;
 if(prev&&prev!==uid){wipe();changed=true}   /* another account's data on this device is never adopted */
 return Promise.all([sb.from('profile_data').select('key,value').eq('user_id',uid),sb.rpc('my_card_state')]).then(function(x){
  if(x[0].error||x[1].error)throw(x[0].error||x[1].error);
  var rows=x[0].data||[],st=x[1].data,remote={};rows.forEach(function(z){remote[z.key]=z.value});
  var up=[];
  if(!remote['clique.profile.v1']){   /* first run for this account: adopt what is on this device, seed the rest EMPTY (never the demo content) */
   var nm=(s.user.user_metadata&&(s.user.user_metadata.full_name||s.user.user_metadata.name))||(s.user.email||'').split('@')[0]||'New user';
   var def={'clique.profile.v1':{name:nm,username:st.username,bio:'',location:'',presence:'online',avatar:'',cover:''},
    'clique.wallet.v1':{v:2,name:nm,balance:0,balPublic:false,layout:'carousel',featured:null,methods:[]},
    'clique.accounts.v1':{socials:[],games:[]},'clique.education.v1':{v:1,mode:'auto',items:[]},'clique.space.v6':[]};
   /* Whatever this device holds at this point is the app's built-in demo content (wallet, notes...), never the customer's data. A new account always starts from the empty defaults. */
   KEYS.forEach(function(k){_rm.call(LS,k)});
   Object.keys(def).forEach(function(k){changed=true;_set.call(LS,k,JSON.stringify(def[k]));up.push({user_id:uid,key:k,value:def[k]})});   /* changed: the app must re-read what was just seeded */
  }else{
   Object.keys(remote).forEach(function(k){var raw=_get.call(LS,k),loc=null;try{loc=raw==null?null:JSON.parse(raw)}catch(e){}
    if(loc==null||canon(loc)!==canon(remote[k])){_set.call(LS,k,JSON.stringify(remote[k]));changed=true}});
   KEYS.forEach(function(k){if(!(k in remote)){var raw=_get.call(LS,k);if(raw!=null){try{up.push({user_id:uid,key:k,value:JSON.parse(raw)})}catch(e){}}}});   /* device-only keys are uploaded */
  }
  var done=function(){
   _set.call(LS,'clique.cloud.uid',uid);ready=true;
   if(changed&&!sessionStorage.getItem(RL)){sessionStorage.setItem(RL,'1');location.reload()}else if(!changed)sessionStorage.removeItem(RL);
  };
  if(!up.length)return done();
  return sb.from('profile_data').upsert(up,{onConflict:'user_id,key'}).then(function(w){if(w.error)throw w.error;done()});
 });
}).catch(function(err){console.warn('CLIQUE sync unavailable:',err&&err.message)});
})();
