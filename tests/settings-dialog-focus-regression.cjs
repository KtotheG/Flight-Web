/* Exact app keyboard/modal lifecycle with deterministic DOM and fetch fixtures. */
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const root = path.join(__dirname, '../web');
const src = fs.readFileSync(process.argv[2] || path.join(root,'app.js'),'utf8');
const html = fs.readFileSync(process.argv[3] || path.join(root,'index.html'),'utf8');
function boot(saved) {
  const nodes = new Map(), handlers = new Map(), requests = [], persisted = [], root = {children: []};
  const doc = {querySelectorAll:()=>[], visibilityState:'visible',
    addEventListener:(name, fn)=>{if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn);},
    getElementById: node, createElement:()=>fake('generated')};
  const ctx = new Proxy({}, {get:()=>()=>{}});
  function fake(id){
    const cls=new Set(), events=new Map();
    const n={id,tabIndex:-1,inert:false,disabled:false,isConnected:true,textContent:'',innerHTML:'',value:'',children:[],handlers:events,style:{setProperty(){}},
      classList:{contains:k=>cls.has(k),toggle:(k,b)=>b?cls.add(k):cls.delete(k),add:k=>cls.add(k),remove:k=>cls.delete(k)},
      getContext:()=>ctx,querySelectorAll:()=>[],getAttribute:()=>null,setAttribute(){},
      getClientRects(){for(let p=this;p?.classList;p=p.parentElement)if(p.classList.contains('hidden'))return [];return [{}];},
      closest(){for(let p=this;p;p=p.parentElement)if(p.inert)return p;return null;},
      contains(other){for(let p=other;p;p=p.parentElement)if(p===this)return true;return false;},
      focus(opts){this.focusOptions=opts;doc.activeElement=this;for(const fn of handlers.get('focusin')||[])fn({target:this});},
      blur(){if(doc.activeElement===this)doc.activeElement=doc.body;},
      addEventListener(k,fn){events.set(k,fn);},
      appendChild(child){child.parentElement=this;this.children.push(child);},removeChild(){},
    };return n;
  }
  function node(id){if(!nodes.has(id))nodes.set(id,fake(id));return nodes.get(id);}
  doc.body=doc.activeElement=node('body');
  for(const id of ['radar','topbar','sheet','weather','weather-data-pill','settings','setup','confirm','notice','legend','find','bottom']){
    const n=node(id); n.parentElement=root;root.children.push(n);
  }
  for(const id of ['settings','setup','confirm','notice','legend','find','layers-panel','weather-panel','detail-panel','toolbar'])node(id).classList.add('hidden');
  const append=(parent,...ids)=>ids.forEach(id=>node(parent).appendChild(node(id)));
  append('topbar','btn-settings','btn-find');append('sheet','toolbar','weather-panel','layers-panel','btn-controls');
  append('toolbar','btn-settings2','btn-home');append('weather-panel','station');
  append('weather-data-pill','weather-radar-credit');
  append('settings','settings-title','settings-close','pick-h','home-text','end-setting','hidden-setting','disabled-setting');
  append('setup','setup-title','setup-text');
  for(const id of ['settings-close','pick-h','home-text','end-setting','hidden-setting','disabled-setting','btn-settings','btn-find','btn-settings2','btn-home','btn-controls','weather-radar-credit'])node(id).tabIndex=0;
  node('hidden-setting').classList.add('hidden');node('disabled-setting').disabled=true;node('weather').inert=true;
  node('settings').querySelectorAll=()=>node('settings').children;
  const location=new URL('https://settings.test/index.html'), navigator={onLine:true};
  const win={document:doc,location,navigator,innerWidth:390,innerHeight:844,addEventListener(){},
    getComputedStyle(el){return {visibility:el.id==='btn-settings2'&&el.invisible?'hidden':'visible'};}};
  const sandbox={window:win,document:doc,navigator,location,URL,URLSearchParams,requestAnimationFrame(){},Math,Date,console,Image:class{},
    setTimeout:()=>1,clearTimeout(){},setInterval:()=>2,
    localStorage:{getItem:()=>JSON.stringify(saved),setItem:(k,v)=>persisted.push(JSON.parse(v))},
    fetch(url){return new Promise(resolve=>requests.push({url,resolve}));}};
  vm.runInNewContext(src,sandbox);
  function fire(id,event,extra={}){const el=node(id), fn=el.handlers.get(event);assert.ok(fn,id+':'+event);const e={defaultPrevented:false,preventDefault(){this.defaultPrevented=true;},...extra};fn.call(el,e);return e;}
  return {node,doc,fire,requests,persisted,win};
}
(async()=>{
 const h=boot({home:{lat:32,lon:-111}}), {node,doc,fire}=h;
 const click=id=>fire(id,'click'), key=(k,shiftKey=false)=>fire('settings','keydown',{key:k,shiftKey});
 click('btn-settings');
 assert.equal(doc.activeElement.id,'settings-title','main entry places focus in the dialog');
 assert.equal(doc.activeElement.focusOptions.preventScroll,true,'dialog focus does not move the map');
 for(const sibling of ['radar','topbar','sheet','weather-data-pill','setup','confirm','notice','bottom'])assert.equal(node(sibling).inert,true,sibling);
 assert.equal(node('settings').inert,false);
 assert.equal(key('Tab').defaultPrevented,true);
 assert.equal(doc.activeElement.id,'settings-close');
 assert.equal(key('Tab',true).defaultPrevented,true);
 assert.equal(doc.activeElement.id,'end-setting','last valid stop excludes disabled and hidden controls');
 assert.equal(key('Tab').defaultPrevented,true);
 assert.equal(doc.activeElement.id,'settings-close');
 node('weather-radar-credit').focus();assert.equal(doc.activeElement.id,'settings-title','focus that escaped native inert is redirected');
 node('home-text').value='Old address';fire('home-form','submit');
 const geocode=h.requests.find(x=>x.url.startsWith('/api/geocode'));
 assert.ok(geocode);
 assert.equal(key('Escape').defaultPrevented,true);
 assert.equal(doc.activeElement.id,'btn-settings');
 assert.equal(node('sheet').inert,false);assert.equal(node('weather-data-pill').inert,false);
 assert.equal(node('weather').inert,true,'preserves any pre-existing inert state');
 geocode.resolve({ok:true,status:200,json:()=>Promise.resolve({lat:44,lon:-122,label:'Old'})});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(h.win.FlightWeb.state().S.home.lat,32,'Escape cancels stale Home choice');
 click('btn-controls');click('btn-settings2');assert.equal(doc.activeElement.id,'settings-title');
 click('settings-close');assert.equal(doc.activeElement.id,'btn-settings2','close restores toolbar trigger');
 click('btn-settings2');node('btn-settings2').invisible=true;click('settings-close');assert.equal(doc.activeElement.id,'btn-settings','hidden toolbar uses main trigger fallback');
 assert.match(html,/<section id="settings"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="settings-title"/);
 assert.match(html,/<span id="settings-title"[^>]*tabindex="-1">SETTINGS/);
 const empty=boot({home:null});
 assert.equal(empty.doc.activeElement.id,'setup-title','first-run Setup owns focus');
 empty.fire('btn-settings','click');
 assert.equal(empty.doc.activeElement.id,'setup-title','Settings cannot steal focus from Setup');
 assert.equal(empty.node('settings').classList.contains('hidden'),true);
 console.log('PASS Settings dialog labeling, inert siblings, keyboard loop, Escape/close and trigger recovery, Home cancellation, Setup isolation');
})().catch(error=>{console.error(error);process.exitCode=1;});
