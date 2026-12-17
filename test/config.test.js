import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {validate,gatewayModels,standbyConnection,resolveConnection,magpieGatewayBase,MAGPIE_AGENT_KEY} from '../lib/config.js';
import {connect,agent} from '../agent.js';
import {version} from '../version.js';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const manifest=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
const c={enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'provider/model',models:[{id:'provider/model'}]};
test('plugin is a Magpie agent and maps supplied credentials and models',()=>{assert.equal(agent.id,'cursor-bridge');const out=connect({gateway:{v1:c.gateway,key:c.key},models:c.models});assert.equal(out.key,c.key);assert.deepEqual(validate({...out,model:c.model}).models,[{id:c.model,name:c.model,context:null}]);});
test('disconnected configuration is inactive',()=>{assert.equal(validate({}),null);assert.equal(validate({...c,enabled:false}),null);});
test('refuses remote gateway and credential-bearing URL',()=>{for(const gateway of ['https://evil.example/v1','http://127.0.0.1.evil.example','http://key@127.0.0.1','file:///tmp/test'])assert.throws(()=>validate({...c,gateway}));});
test('selected model must exist and IDs must be unique',()=>{assert.throws(()=>validate({...c,model:'missing'}));assert.throws(()=>validate({...c,models:[...c.models,...c.models]}));});
test('empty catalogue is a valid standby connection',()=>{
  const standby=standbyConnection(c.gateway);
  assert.deepEqual(validate(standby),standby);
  assert.equal(standby.key,MAGPIE_AGENT_KEY);
  assert.deepEqual(standby.models,[]);
  assert.equal(standby.model,'');
  // A selection still cannot point outside an empty catalogue.
  assert.throws(()=>validate({...c,model:'missing',models:[]}));
});
test('resolveConnection stays in standby only while Magpie has no models',()=>{
  const gateway='http://127.0.0.1:3999/v1';
  assert.deepEqual(JSON.parse(resolveConnection('{}',{gateway,empty:true})),standbyConnection(gateway));
  assert.equal(resolveConnection('{}',{gateway,empty:false}),'{}');
  // A partial file from the CLI is replaced by standby when no models exist.
  assert.deepEqual(JSON.parse(resolveConnection(JSON.stringify({model:'p/m'}),{gateway,empty:true})),standbyConnection(gateway));
  // A real connection wins while Magpie still has models.
  const real=JSON.stringify(c);
  assert.equal(resolveConnection(real,{gateway,empty:false}),real);
  // With no provider models left a stale selection falls back to standby on
  // the same gateway and key instead of failing validation in a loop.
  assert.deepEqual(JSON.parse(resolveConnection(real,{gateway,empty:true})),{...standbyConnection(c.gateway),key:c.key});
  // An explicit disable is always a disconnect.
  const off=JSON.stringify({...c,enabled:false});
  assert.equal(resolveConnection(off,{gateway,empty:true}),off);
});
test('magpieGatewayBase takes the port from gateway.json and probes loopback only',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cursor-bridge-gateway-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.equal(magpieGatewayBase(dir),null);
  fs.writeFileSync(path.join(dir,'gateway.json'),JSON.stringify({addr:'127.0.0.1:3425'}));
  assert.equal(magpieGatewayBase(dir),'http://127.0.0.1:3425');
  fs.writeFileSync(path.join(dir,'gateway.json'),JSON.stringify({addr:'0.0.0.0:3425'}));
  assert.equal(magpieGatewayBase(dir),'http://127.0.0.1:3425');
  fs.writeFileSync(path.join(dir,'gateway.json'),JSON.stringify({addr:'not-an-address'}));
  assert.equal(magpieGatewayBase(dir),null);
});
test('live gateway names win over the recorded connection copy',async t=>{
  let authorization='',userAgent='';
  const server=http.createServer((req,res)=>{
    authorization=req.headers.authorization||'';
    userAgent=req.headers['user-agent']||'';
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({data:[
      {id:'provider/model',name:'Fresh name',context_window:200000},
      {id:'provider/other'}
    ]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const config={...c,gateway:`http://127.0.0.1:${server.address().port}/v1`,models:[
    {id:'provider/model',name:'Old name',context:1000},
    {id:'provider/other',name:'Other old'}
  ]};
  const out=await gatewayModels(config);
  assert.equal(authorization,`Bearer ${c.key}`);
  assert.equal(userAgent,`cursor-magpie-bridge/${version}`);
  assert.deepEqual(out.models,[
    {id:'provider/model',name:'Fresh name',context:200000},
    {id:'provider/other',name:'Other old',context:null}
  ]);
});
test('manifest exposes the control host and the agent-row console page',()=>{
  assert.equal(manifest.main,'./control/host.js');
  assert.equal(manifest.magpie.page.file,'ui/console.html');
  assert.deepEqual(manifest.magpie.page.service,{port:3580,option:'controlPort'});
  assert.deepEqual(manifest.magpie.actions.map(action=>[action.id,action.menu]),[['console','agent']]);
  assert.equal(manifest.magpie.panels,undefined);
  for(const file of ['control/host.js','control/server.js','control/ui.html','ui/console.html','ui/console-page.js']) assert.ok(fs.existsSync(path.join(root,file)),file);
});
