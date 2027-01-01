'use strict';
const { chromium, devices }=require('playwright');
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');
const origin='https://retina-airspace.test', root=path.resolve(process.argv[2]||path.join(__dirname,'../web')), needLegend=process.argv[3]==='--legend';
const cases=[
  ['iPhone portrait',390,844,3,'iPhone 13'],
  ['iPhone landscape',844,390,3,'iPhone 13'],
  ['iPad portrait',820,1180,2,'iPad Mini'],
  ['iPad landscape',1180,820,2,'iPad Mini']
];
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||'/tmp/chromium',args:['--no-sandbox']});
 try {
  for(const [label,width,height,deviceScaleFactor,device] of cases){
   const context=await browser.newContext({...devices[device],viewport:{width,height},deviceScaleFactor,serviceWorkers:'block'});
   try{
    const page=await context.newPage(), errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const png=await page.evaluate(()=>{
      const c=document.createElement('canvas');c.width=c.height=256;const x=c.getContext('2d');x.fillStyle='#94caff';x.fillRect(32,32,192,192);
      return c.toDataURL().split(',')[1];
    });
    let active=0,peak=0,tiles=0;
    const frame=Math.floor(Date.now()/1000)-20;
    await page.addInitScript(()=>{
      localStorage.setItem('flight-web-settings-v1',JSON.stringify({home:{lat:45.6,lon:-122.6},range:250,layers:2,photo:false}));
      window.weatherPaint={count:0,smoothed:0,mosaic:0,mosaicSmoothed:0};
      const real=CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage=function(...args){
        if(args[0]?.src?.startsWith('blob:')){window.weatherPaint.count++;if(this.imageSmoothingEnabled)window.weatherPaint.smoothed++;}
        if(args[0] instanceof HTMLCanvasElement&&this.canvas&&this.canvas.id==='radar'){window.weatherPaint.mosaic++;if(this.imageSmoothingEnabled)window.weatherPaint.mosaicSmoothed++;}
        return real.apply(this,args);
      };
    });
    await page.route('**/*',async r=>{
      const u=new URL(r.request().url());if(u.origin!==origin)return r.abort();
      if(u.pathname==='/api/adsb')return r.fulfill({headers:{'X-Flight-Aircraft-Source':'adsb.lol'},json:{now:Date.now(),ac:[]}});
      if(u.pathname==='/api/observed-cloud')return r.fulfill({json:{frame}});
      if(u.pathname.startsWith('/tiles/cloud/')){
        tiles++;active++;peak=Math.max(peak,active);
        try {await new Promise(ok=>setTimeout(ok,55));await r.fulfill({headers:{'Content-Type':'image/png','X-Cloud-Coverage':'full','X-Cloud-Present':'1'},body:Buffer.from(png,'base64')});}
        finally{active--;}
        return;
      }
      const f=path.join(root,u.pathname);
      return fs.existsSync(f)&&fs.statSync(f).isFile()?r.fulfill({path:f}):r.fulfill({status:404});
    });
    await page.goto(origin+'/index.html',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>window.weatherPaint?.count>0);
    const got=await page.evaluate(()=>{
      const c=document.getElementById('radar'),r=c.getBoundingClientRect();
      return [c.width,c.height,r.width,r.height,devicePixelRatio,window.weatherPaint.smoothed];
    });
    assert.deepEqual(got,[width*deviceScaleFactor,height*deviceScaleFactor,width,height,deviceScaleFactor,0]);
    const mosaic=await page.evaluate(()=>[window.weatherPaint.mosaic,window.weatherPaint.mosaicSmoothed]);
    assert.ok(mosaic[0]>0&&mosaic[1]===mosaic[0],label+' v31 cloud mosaic is scaled with smoothing '+JSON.stringify(mosaic));
    assert.ok(tiles>0&&peak<=6,label+' bounded cloud tile concurrency');
    if(needLegend){
      const legend=page.locator('#cloud-color-legend');
      await legend.waitFor({state:'visible'});
      const text=await legend.textContent();
      assert.match(text,/colder/i);assert.match(text,/warmer/i);
      const bounds=await legend.boundingBox();
      assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width&&bounds.y>=0&&bounds.y+bounds.height<=height,label+' unclipped legend');
    }
    {
      // v31: cloud legend sits bottom-left above the status bar, clear of the bar, Controls and edges.
      const legend=page.locator('#cloud-color-legend');
      await legend.waitFor({state:'visible',timeout:15000});
      const place=await page.evaluate(()=>{
        const box=el=>{const b=el.getBoundingClientRect();return {l:b.left,r:b.right,t:b.top,b:b.bottom,w:b.width,h:b.height};};
        const vis=el=>el&&!el.classList.contains('hidden')&&getComputedStyle(el).display!=='none'&&el.getBoundingClientRect().width>0;
        const controls=document.getElementById('btn-controls');
        return {legend:box(document.getElementById('cloud-color-legend')),bottom:box(document.getElementById('bottom')),
          controls:vis(controls)?box(controls):null,vw:innerWidth,vh:innerHeight,
          text:document.getElementById('cloud-color-legend').textContent.replace(/\\s+/g,' ').trim()};
      });
      const hit=(a,b)=>a&&b&&a.l<b.r&&b.l<a.r&&a.t<b.b&&b.t<a.b;
      const L=place.legend;
      assert.ok(L.l<place.vw/2,label+' legend is on the left '+JSON.stringify(place));
      assert.ok(L.b<=place.bottom.t+0.5,label+' legend sits above the bottom status bar '+JSON.stringify(place));
      assert.ok(L.t>place.vh/2,label+' legend is in the lower half '+JSON.stringify(place));
      assert.ok(L.l>=0&&L.r<=place.vw&&L.b<=place.vh,label+' legend inside viewport '+JSON.stringify(place));
      assert.ok(!hit(L,place.controls),label+' legend does not overlap Controls '+JSON.stringify(place));
      assert.match(place.text,/colder/i); assert.match(place.text,/warmer/i);
      console.log(label,'legend bottom-left',JSON.stringify({l:Math.round(L.l),b:Math.round(L.b),barTop:Math.round(place.bottom.t)}));
    }
    assert.deepEqual(errors,[]);
    console.log(label,got[0]+'×'+got[1]+' physical px', 'concurrent tiles '+peak, needLegend?'legend visible':'map baseline');
   } finally {await context.close();}
  }
 } finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
