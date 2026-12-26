// SPDX-License-Identifier: GPL-2.0-only
// Test the shipped browser code with synthetic tables. No device data or npm install.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const web = file => readFileSync(new URL('../产物/cvchg/webroot/' + file, import.meta.url), 'utf8');
const initial = {
  CURVE_ENABLED:'0', CURVE_VALID:'1', CURVE_SCHEMA:'0123456789abcdef', CURVE_REV:'0000000000000000',
  CURVE_DATA:'5000,2000,4500,2500',
  CURVE_META:'0-55-0:11000,4100,5000,30,5000:11000,4560,2000,0,2000;' +
    '55-90-1:11000,4120,4500,0,4500:11000,4560,2500,0,2500'
};
const live = {
  HOOK_LOADED:'1', PUC_STAT:'0 0 1 0 1 1096 0 0', CHARGE_TYPE:'15', WIRED_ONLINE:'1',
  CURVE_ENABLED:'1', CURVE_VALID:'1', CURVE_READY:'1', CURVE_SYNC:'1', CURVE_ACTIVE:'1',
  CURVE_INDEX:'1', CURVE_ROWS:'2', CURVE_LEVEL:'1', CURVE_MA:'2500', CURVE_LIMIT:'1500'
};

class Element {
  children=[]; attrs={}; classes=new Set(); value='';
  classList={toggle:(c,v)=>v?this.classes.add(c):this.classes.delete(c)};
  setAttribute(k,v) { this.attrs[k]=v; }
  addEventListener(name,fn) { this['on'+name]=fn; }
  appendChild(child) { child.parentElement=this; this.children.push(child); return child; }
  insertRow() { return this.appendChild(new Element()); }
  insertCell() { return this.appendChild(new Element()); }
  set textContent(v) { this.text=String(v); this.children.length=0; }
  get textContent() { return this.text; }
  closest(tag) { assert.equal(tag,'tr'); return this.parentElement.parentElement; }
  focus() { this.focused=true; }
  click() { if (!this.disabled) this.onclick(); }
}

async function setup(override={}) {
  const ids = [...web('index.html').matchAll(/id="(curve\w+)"/g)].map(m=>m[1]);
  assert.equal(ids.length,new Set(ids).size);
  const dom = Object.fromEntries(ids.map(k=>[k,new Element()]));
  new Element().appendChild(new Element()).appendChild(dom.curveRows);
  const document={getElementById:k=>dom[k],createElement:()=>new Element()};
  const window=new Element();
  runInNewContext(web('curve.js'),{document,window});
  let q=Promise.resolve();
  const config={...initial,...override}, writes=[];
  const api={
    read:async()=>({...config}),
    write:async(on,csv,schema,revision)=>{
      assert.equal(schema,config.CURVE_SCHEMA);
      assert.equal(revision,config.CURVE_REV);
      writes.push([on,csv]);
      Object.assign(config,{CURVE_ENABLED:on?'1':'0',CURVE_DATA:csv,CURVE_VALID:'1',
        CURVE_REV:String(writes.length).padStart(16,'0')});
      return {...config};
    },
    refresh:async()=>{}, enqueue:fn=>{q=q.then(fn);return q;},
    confirm:(_t,_b,cb)=>cb(), toast:()=>{}
  };
  const editor=window.createCurveEditor(api);
  const e=k=>dom['curve'+k];
  const input=i=>e('Rows').children[i].children[4].children[0];
  const change=(i,v)=>{ input(i).value=v; input(i).oninput(); };
  await editor.load();
  return {e,input,change,config,writes,editor,flush:()=>q};
}

test('equal-length profiles use kernel index, protocol, layout and readback',async()=>{
  const {editor,e,input}=await setup({CURVE_ENABLED:'1'});
  editor.status(live);
  assert.equal(e('Pill').textContent,'已匹配');
  assert.match(e('Live').textContent,/目标 2500 mA.*限流 1500 mA/);
  assert.equal(e('Match').hidden,false);
  e('Match').click();
  assert.equal(input(1).value,'2500');
  for (const patch of [{CURVE_INDEX:'2'},{CURVE_LEVEL:'2'},{CURVE_SKIPS:'1'},
    {CURVE_MA:'2550'},{CHARGE_TYPE:'14'},{CURVE_SYNC:'0'},{HOOK_LOADED:'0'},
    {CURVE_ACTIVE:'0'},{CURVE_READY:'0'},{PUC_STAT:'0 0 1 1 1 1096'}]) {
    editor.status({...live,...patch});
    assert.notEqual(e('Pill').textContent,'已匹配');
  }
});

test('saving keeps switch state, disabling ignores incomplete edits, reset is a draft',async()=>{
  const {e,change,input,writes,flush}=await setup();
  e('From').value='0'; e('To').value='1'; e('FillMa').value='1850'; e('Fill').click();
  assert.equal(input(1).value,'1850');
  e('Save').click(); await flush();
  e('Switch').click(); await flush();
  change(0,'');
  assert.equal(e('Save').disabled,true);
  e('Switch').click(); await flush();
  const csv='1850,1850,4500,2500';
  assert.deepEqual(writes,[[false,csv],[true,csv],[false,csv]]);
  assert.equal(input(0).value,'');
  e('ResetAll').click();
  assert.equal(input(0).value,'5000');
  assert.equal(writes.length,3);
  e('Save').click(); await flush();
  assert.deepEqual(writes[3],[false,initial.CURVE_DATA]);
});

test('invalid edits and incomplete responses cannot reach the writer',async()=>{
  const {e,change,writes}=await setup();
  for(const n of ['5001','5050','1950','0','5e3','500;echo','0450']){
    change(0,n);
    assert.equal(e('Save').disabled,true);
  }
  assert.deepEqual(writes,[]);
  for(const patch of [{CURVE_DATA:'2000'},{CURVE_SCHEMA:'bad'},{CURVE_META:'0-55-0:1'}]){
    const invalid=await setup(patch);
    assert.equal(invalid.e('Switch').disabled,true);
    assert.equal(invalid.e('Message').hidden,false);
  }
});

test('stale revisions block writes, even after another edit or changing profiles',async()=>{
  const {editor,e,change,writes,config,flush}=await setup();
  change(0,'4000');
  config.CURVE_REV='0123456789abcdef';
  e('Save').click(); await flush();
  assert.match(e('Message').textContent,/别处/);
  assert.equal(e('Save').disabled,true);
  editor.status({...live,CURVE_REV:config.CURVE_REV});
  e('Soc').children[1].click();
  change(1,'2150');
  assert.equal(e('Save').disabled,true);
  assert.equal(e('Switch').disabled,true);
  assert.notEqual(e('Pill').textContent,'已匹配');
  assert.deepEqual(writes,[]);
  await editor.load(true);
  assert.equal(e('Switch').disabled,false);
});
