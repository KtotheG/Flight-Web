import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare/entry.js";
import legacyWorker from "../worker.js";

const origin = "https://airspace.workers.dev";
const assets=[];
const env={ASSETS:{fetch:async request=>{
  const url=new URL(request.url);
  assets.push([url.pathname,url.search,request.method]);
  return new Response(request.method==="HEAD"?null:"static",{
    status:["/index.html","/app.js","/sw.js","/manifest.json"].includes(url.pathname)?200:404
  });
}}};

function request(path, init={}, edgeIp, trusted=true) {
  const h=new Headers(init.headers);
  if(edgeIp) h.set("CF-Connecting-IP",edgeIp);
  const r=new Request(origin+path,{...init,headers:h});
  if(edgeIp && trusted)Object.defineProperty(r,"cf",{value:{colo:"LAX"}});
  return r;
}

function setup(app){
  const network=[], memory=new Map(), record={matches:[],puts:[]};
  globalThis.fetch=async request=>{
    network.push({url:request.url,method:request.method});
    return app(request,network);
  };
  globalThis.caches={default:{
    async match(req){
      assert.equal(req.method,"GET");
      record.matches.push(req.url);
      return memory.get(req.url)?.clone();
    },
    async put(req,resp){
      assert.equal(req.method,"GET");
      record.puts.push(req.url);
      memory.set(req.url,resp.clone());
    },
  }};
  return {network,record};
}
const adsb="/api/adsb?lat=0&lon=-30&dist=25";

test("Cloudflare canonical ADS-B preserves quota and never calls unauthenticated fallback",async()=>{
  const m=setup(()=>new Response('',{status:429,headers:{'Retry-After':'120'}}));
  const r=await worker.fetch(request(adsb,{},'192.0.2.82'),env);
  assert.equal(r.status,429);
  assert.equal(r.headers.get('Retry-After'),'120');
  assert.deepEqual(await r.json(),{error:'too many requests'});
  assert.deepEqual(m.network.map(x=>x.url),['https://api.adsb.lol/v2/point/0.0000/-30.0000/25']);
});
test("root alias and exact static/PWA assets use bound assets", async()=>{
  assert.equal(await (await worker.fetch(request("/?a=1"),env)).text(),"static");
  assert.deepEqual(assets.at(-1),["/index.html","?a=1","GET"]);
  assert.equal((await worker.fetch(request("/index.html"),env)).status,200);
  assert.equal((await worker.fetch(request("/app.js?v=1"),env)).status,200);
  assert.equal((await worker.fetch(request("/sw.js"),env)).status,200);
  assert.equal((await worker.fetch(request("/manifest.json"),env)).status,200);
  assert.equal((await worker.fetch(request("/no-such-file"),env)).status,404);
});
test("health, cross-origin, preflight and method gate do not call providers", async()=>{
  const m=setup(()=>{throw Error("unexpected network");});
  const health=await worker.fetch(request("/healthz"),env);
  assert.deepEqual(await health.json(),{ok:true});
  assert.equal(health.headers.get("access-control-allow-origin"),null);
  assert.equal(health.headers.get("cross-origin-resource-policy"),"same-origin");
  assert.equal(await (await worker.fetch(request("/healthz",{method:"HEAD"}),env)).text(),"");
  for (const headers of [{Origin:"https://unrelated.invalid"},{"Sec-Fetch-Site":"cross-site"}]) {
    assert.equal((await worker.fetch(request(adsb,{headers}),env)).status,403);
  }
  assert.equal((await worker.fetch(request(adsb,{method:"OPTIONS",headers:{Origin:"https://unrelated.invalid"}}),env)).status,403);
  assert.equal((await worker.fetch(request(adsb,{method:"POST",headers:{Origin:origin}}),env)).status,405);
  assert.equal(m.network.length,0);
});
test("bounded canonical ADS-B returns aircraft and removes upstream cookies/CORS",async()=>{
  const m=setup(()=>Response.json({ac:[{hex:"abc123"}]},{headers:{"Set-Cookie":"not-forwarded=1","Access-Control-Allow-Origin":"*"}}));
  const r=await worker.fetch(request(adsb,{headers:{Origin:origin,"Sec-Fetch-Site":"same-origin"}},"2001:db8::1"),env);
  assert.equal(r.status,200);assert.equal((await r.json()).ac[0].hex,"abc123");
  assert.equal(r.headers.get("set-cookie"),null);
  assert.equal(r.headers.get("access-control-allow-origin"),null);
  assert.equal(r.headers.get("cache-control"),"no-store");
  assert.deepEqual(m.network.map(r=>r.url),["https://api.adsb.lol/v2/point/0.0000/-30.0000/25"]);
  assert.deepEqual(m.record.puts,[m.network[0].url]);
});
test("Cloudflare logs only primary category/status and never retries another provider",async()=>{
  for(const kind of ["status","transport"]){
    const m=setup(()=>{
      if(kind==="transport")throw new TypeError("mock exception with https://untrusted.invalid/secret");
      return new Response("not authorized",{status:403});
    });
    const logged=[], warn=console.warn;
    console.warn=(...parts)=>logged.push(parts);
    try {
      const r=await worker.fetch(request(adsb,{},"198.51.100.42"),env);
      assert.equal(r.status,502);assert.deepEqual(await r.json(),{error:"upstream unavailable"});
      assert.deepEqual(m.network.map(r=>r.url),["https://api.adsb.lol/v2/point/0.0000/-30.0000/25"]);
      assert.deepEqual(logged,[["flight-web adsb.lol",kind==="status"?"http":"transport",kind==="status"?403:0]]);
    }finally{console.warn=warn;}
  }
});
test("upstream Retry-After HTTP-date, missing header, and outliers are safe and bounded",async()=>{
  const date=new Date(Date.now()+120000).toUTCString();
  for(const [supplied,expected] of [[date,date],[null,"60"],["invalid","60"],["999999999","86400"]]){
    const m=setup(()=>new Response('',{status:429,headers:supplied?{"Retry-After":supplied}:{}}));
    const r=await worker.fetch(request(adsb,{},"198.51.100.43"),env);
    assert.equal(r.status,429);assert.equal(r.headers.get("Retry-After"),expected);
    assert.equal(m.network.length,1);assert.equal(m.record.puts.length,0);
  }
});
test("legacy Worker still retries the established Python-compatible alternate route",async()=>{
  const m=setup(r=>new URL(r.url).hostname==="api.adsb.lol" ?
    new Response('',{status:503}) : Response.json({ac:[{hex:"abc123"}]}));
  const r=await legacyWorker.fetch(request(adsb,{},"198.51.100.44"));
  assert.equal(r.status,200);
  assert.deepEqual(await r.json(),{ac:[{hex:"abc123"}]});
  assert.deepEqual(m.network.map(x=>x.url),["https://api.adsb.lol/v2/lat/0.0000/lon/-30.0000/dist/25","https://api.airplanes.live/v2/point/0.0000/-30.0000/25"]);
});
test("invalid radius, query and tile do not call upstream",async()=>{
  const m=setup(()=>{throw Error("unexpected network");});
  for(const path of [adsb+"&unexpected=1","/api/adsb?lat=0&lon=-30&dist=251",
      "/tiles/sectional/10/1024/0","/tiles/eox/2/0/0.jpg?x=1"]){
    assert.equal((await worker.fetch(request(path,{},"192.0.2.2"),env)).status,400);
  }
  assert.equal(m.network.length,0);
});
test("real provider routes preserve weather, reports, tiles and ATIS never uses a POST cache key",async()=>{
  const m=setup(r=>{
    const u=new URL(r.url);
    if(u.hostname==="atisrelay.com")return new Response('data: {"result":{"content":[{"text":"TEST ATIS"}]}}');
    if(u.hostname==="tiles.arcgis.com")return new Response(new Uint8Array([1,2,3]),{headers:{"Content-Type":"image/jpeg"}});
    return Response.json([]);
  });
  const get=path=>worker.fetch(request(path,{},"192.0.2.3"),env);
  assert.equal((await get("/api/weather?latitude=0&longitude=-30&current=temperature_2m")).status,200);
  assert.equal((await get("/api/metar?bbox=0,-31,1,-30")).status,200);
  assert.equal((await get("/api/weather-report?type=metar&ids=KTUS")).status,200);
  assert.equal(await (await get("/api/weather-report?type=atis&ids=KTUS")).text(),"TEST ATIS");
  assert.equal(m.network.find(m=>m.url.includes("atisrelay")).method,"POST");
  assert.equal(m.record.matches.some(m=>m.includes("atisrelay")),false);
  const tile=await get("/tiles/sectional/10/1023/0");
  assert.equal(tile.status,200);assert.equal(tile.headers.get("content-type"),"image/jpeg");
  assert.equal(tile.headers.get("cross-origin-resource-policy"),"same-origin");
  assert.deepEqual([...new Uint8Array(await tile.arrayBuffer())],[1,2,3]);
});
test("cache malfunction does not block valid provider data",async()=>{
  const m=setup(()=>Response.json({ac:[]}));
  globalThis.caches.default.match=async()=>{throw Error("offline cache");};
  globalThis.caches.default.put=async()=>{throw Error("offline cache");};
  const r=await worker.fetch(request(adsb,{},"192.0.2.4"),env);
  assert.equal(r.status,200);assert.deepEqual(await r.json(),{ac:[]});assert.equal(m.network.length,1);
});
test("unverified forwarded/IP headers cannot split the fallback identity bucket",async()=>{
  const m=setup(()=>{throw Error("unexpected network");});
  // Distinct locally provided assertions are deliberately ignored. This is a mock only.
  for(let i=0;i<90;i++) {
    const r=await worker.fetch(request("/api/adsb?dist=bogus",{headers:{"X-Forwarded-For":"192.0.2."+i}},"198.51.100."+i,false),env);
    assert.ok(r.status===400||r.status===429);
  }
  const blocked=await worker.fetch(request("/api/adsb?dist=bogus",{headers:{"X-Forwarded-For":"192.0.2.222"}}),env);
  assert.equal(blocked.status,429);
  assert.equal((await worker.fetch(request("/api/adsb?dist=bogus",{},"198.51.100.200"),env)).status,400);
  assert.equal(m.network.length,0);
});

test("Cloudflare home geocoding allows city and US ZIP through only Open-Meteo",async()=>{
  const m=setup(r=>{
    const u=new URL(r.url);
    assert.equal(u.hostname,"geocoding-api.open-meteo.com");
    return Response.json({results:[{name:"Tucson",admin1:"Arizona",country_code:"US",latitude:32.2,longitude:-110.9}]});
  });
  const call=q=>worker.fetch(request("/api/geocode?q="+encodeURIComponent(q),{},"192.0.2.55"),env);
  assert.equal((await (await call("Tucson")).json()).source,"open-meteo");
  assert.equal((await call("85701")).status,200);
  const street=await call("123 Main St");
  assert.equal(street.status,422);
  assert.match((await street.json()).error,/street address unavailable/);
  assert.equal(m.network.length,2);
  assert.equal(m.network.some(r=>r.url.includes("nominatim")),false);
});

test("ATIS public station POST is cached only under exact bounded same-origin station keys",async()=>{
  const m=setup(async r=>{
    assert.equal(r.method,"POST");
    const body=await r.json();
    const station=body.params.arguments.icao;
    return new Response('data: '+JSON.stringify({result:{content:[{text:"ATIS "+station}]}}));
  });
  const get=ids=>worker.fetch(request("/api/weather-report?type=atis&ids="+ids,{},"192.0.2.56"),env);
  assert.equal(await (await get("KTUS")).text(),"ATIS KTUS");
  assert.equal(await (await get("KPHX")).text(),"ATIS KPHX");
  assert.equal(await (await get("KTUS")).text(),"ATIS KTUS");
  assert.equal(m.network.length,2);
  assert.deepEqual(m.record.puts,[origin+"/__flight_private_cache/atis/v1/KTUS",origin+"/__flight_private_cache/atis/v1/KPHX"]);
  assert.equal((await worker.fetch(request("/__flight_private_cache/atis/v1/KTUS"),env)).status,404);
});

test("header and streamed oversized provider bodies are rejected before they reach the browser",async()=>{
  for(const mode of ["header","stream"]){
    const m=setup(()=>{
      if(mode==="header")return new Response("too large",{headers:{"Content-Length":"4194305"}});
      const body=new ReadableStream({start(c){c.enqueue(new Uint8Array(4*1024*1024));c.enqueue(new Uint8Array(1));c.close();}});
      return new Response(body);
    });
    const r=await worker.fetch(request("/api/metar?bbox=0,-31,1,-30",{},"192.0.2.57"),env);
    assert.equal(r.status,502);
    assert.deepEqual(await r.json(),{error:"upstream unavailable"});
    assert.equal(m.network.length,1);assert.equal(m.record.puts.length,0);
  }
});

test("provider body timeout aborts a wedged stream and returns a safe failure",async()=>{
  let aborted=false;
  const m=setup(req=>{
    req.signal.addEventListener("abort",()=>{aborted=true;});
    return new Response(new ReadableStream({start(){/* fixture intentionally never emits or closes */}}));
  });
  const start=Date.now();
  const r=await worker.fetch(request("/api/metar?bbox=0,-31,1,-30",{},"192.0.2.58"),env);
  assert.equal(r.status,502);assert.deepEqual(await r.json(),{error:"upstream unavailable"});
  assert.ok(Date.now()-start<8000,"bounded timeout");
  assert.equal(aborted,true);assert.equal(m.network.length,1);
});
