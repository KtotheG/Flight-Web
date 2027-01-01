'use strict';
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.join(__dirname, '../web'), origin = 'https://precip.test';
(async () => {
  const b = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', args:['--no-sandbox']});
  try {
    for (const [w,h,mode,layer] of [
      [390,844,'wet','precip'],[844,390,'dry','precip'],[390,844,'none','precip'],[390,844,'stale','precip'],
      [390,844,'wet','cloud'],[844,390,'dry','cloud'],[390,844,'none','cloud'],[390,844,'stale','cloud']
    ]) {
      const cloud = layer==='cloud', base='/tiles/'+layer+'/', endpoint='/api/observed-'+layer;
      const title=cloud?'Clouds':'Precip', button=cloud?'Observed cloud cover':'Observed precipitation';
      const lead=cloud?'X-Cloud-':'X-Precip-';
      const p = await b.newPage({viewport:{width:w,height:h}, isMobile:true, hasTouch:true,deviceScaleFactor:2,serviceWorkers:'block'});
      const frame = Math.floor(Date.now()/1000) - (mode==='stale' ? 901 : 60), requests=[], errors=[];
      const fixture = await p.evaluate(() => {
        const c=document.createElement('canvas');c.width=c.height=256;
        const ctx=c.getContext('2d');ctx.fillStyle='#23a6fa';ctx.fillRect(0,0,256,256);
        return c.toDataURL().split(',')[1];
      });
      p.on('pageerror',e=>errors.push(e.message));
      await p.addInitScript(() => {
        localStorage.setItem('flight-web-settings-v1',JSON.stringify({home:{lat:45.6,lon:-122.6},range:250,layers:0,photo:false}));
        const original=CanvasRenderingContext2D.prototype.drawImage;window.precipPaints=0;
        CanvasRenderingContext2D.prototype.drawImage=function(...args){ if(args[0]?.src?.startsWith('blob:')) window.precipPaints++;return original.apply(this,args); };
      });
      await p.route('**/*', r => {
        const u=new URL(r.request().url()); if(u.origin!==origin)return r.abort();
        if(u.pathname.startsWith('/api/')||u.pathname.startsWith('/tiles/'))requests.push(u.pathname);
        if(u.pathname==='/api/adsb')return r.fulfill({headers:{'X-Flight-Aircraft-Source':'adsb.lol'},json:{now:Date.now(),ac:[]}});
        if(u.pathname===endpoint)return r.fulfill({json:{frame}});
        if(u.pathname.startsWith(base))return r.fulfill({headers:{'Content-Type':'image/png',[lead+'Coverage']:mode==='none'?'none':'full',[lead+(cloud?'Present':'Wet')]:mode==='wet'?'1':'0'},body:Buffer.from(fixture,'base64')});
        const f=path.join(root,u.pathname); return fs.existsSync(f)&&fs.statSync(f).isFile()?r.fulfill({path:f}):r.fulfill({status:404});
      });
      await p.goto(origin+'/index.html');
      await p.locator('#btn-controls').tap();
      await p.getByRole('button',{name:button}).tap();
      if (mode==='wet') {
        await p.waitForFunction(()=>window.precipPaints>0);
        await p.waitForFunction(text=>document.getElementById('weather-data-status').textContent.includes(text),title+' observed');
      } else if (mode==='dry') await p.waitForFunction(text=>document.getElementById('weather-data-status').textContent.includes(text),cloud?'no clouds detected':'no precipitation detected');
      else if(mode==='none') await p.waitForFunction(text=>document.getElementById('weather-data-status').textContent.includes(text),cloud?'no satellite coverage':'no radar coverage');
      else await p.waitForFunction(text=>document.getElementById('weather-data-status').textContent.includes(text),title+' unavailable');
      assert.ok(requests.includes(endpoint));
      assert.equal(requests.some(u=>u.startsWith(base+frame+'/')),mode!=='stale');
      assert.equal(requests.includes('/api/weather'),false,'Precip must not query the forecast');
      assert.equal(requests.includes('/api/rainviewer'),false,'Weather Radar stays separate');
      assert.equal(requests.includes(cloud?'/api/observed-precip':'/api/observed-cloud'),false,'other layer stays off');
      assert.equal(await p.evaluate(()=>window.precipPaints>0),mode==='wet');
      assert.deepEqual(errors,[]);
      console.log('PASS mobile '+title+' toggle '+w+'×'+h+' '+mode);
      await p.close();
    }
  } finally {await b.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
