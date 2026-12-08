// Serves /clique-config.js from Vercel environment variables. Only public values are emitted; the service-role key is never read here.
module.exports=(req,res)=>{
  const j=v=>JSON.stringify(String(v||''));
  res.setHeader('Content-Type','application/javascript; charset=utf-8');
  res.setHeader('Cache-Control','public, max-age=300');
  res.end('window.CLIQUE_CONFIG={supabaseUrl:'+j(process.env.SUPABASE_URL)+',supabaseAnonKey:'+j(process.env.SUPABASE_PUBLISHABLE_KEY||process.env.SUPABASE_ANON_KEY)+',publicProfileUrl:'+j(process.env.PUBLIC_PROFILE_URL)+'};');
};
