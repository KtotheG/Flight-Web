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
      window.weatherPaint={count:0,smoothed:0};
      const real=CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage=function(...args){
        if(args[0]?.src?.startsWith('blob:')){window.weatherPaint.count++;if(this.imageSmoothingEnabled)window.weatherPaint.smoothed++;}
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
    assert.ok(tiles>0&&peak<=6,label+' bounded cloud tile concurrency');
    if(needLegend){
      const legend=page.locator('#cloud-color-legend');
      await legend.waitFor({state:'visible'});
      const text=await legend.textContent();
      assert.match(text,/colder/i);assert.match(text,/warmer/i);
      const bounds=await legend.boundingBox();
      assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width&&bounds.y>=0&&bounds.y+bounds.height<=height,label+' unclipped legend');
    }
    assert.deepEqual(errors,[]);
    console.log(label,got[0]+'×'+got[1]+' physical px', 'concurrent tiles '+peak, needLegend?'legend visible':'map baseline');
   } finally {await context.close();}
  }
 } finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
