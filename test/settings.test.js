import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {applyProxy,adoptExternalProtocol,protocolFromSettings,restoreProxy,document} from '../lib/settings.js';
const setup=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cursor-bridge-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return [path.join(dir,'settings.json'),path.join(dir,'undo.json')];};
const route='cursorAgentHost.remoteInferenceRoute';
function withProfiles(settings,profiles,workspaces) {
 const user=path.dirname(settings);
 const files={};
 for(const [id,text] of Object.entries(profiles)) {
  const dir=path.join(user,'profiles',id);
  fs.mkdirSync(dir,{recursive:true});
  files[id]=path.join(dir,'settings.json');
  fs.writeFileSync(files[id],text);
 }
 fs.mkdirSync(path.join(user,'globalStorage'),{recursive:true});
 const userDataProfiles=Object.keys(profiles).map(location=>({location}));
 fs.writeFileSync(path.join(user,'globalStorage','storage.json'),JSON.stringify({userDataProfiles,profileAssociations:{workspaces}}));
 return files;
}
test('only the route is added to the SSH profile and restore preserves its original JSONC',t=>{
 const [s,j]=setup(t);
 const original='{// profile\n "editor.fontSize": 14,\n}\n';
 const files=withProfiles(s,{'-abc':original,local:'{}',direct:JSON.stringify({[route]:'never'}),broken:'{'},{
  'vscode-remote://ssh-remote%2Bh20/project':'-abc','file:///work':'local',
  'vscode-remote://ssh-remote+other/work':'direct','vscode-remote://ssh-remote+test/work':'broken'
 });
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(document(files['-abc']).data,{'editor.fontSize':14,[route]:'always'});
 assert.deepEqual(document(files.local).data,{});
 assert.deepEqual(document(files.direct).data,{[route]:'never'});
 assert.equal(fs.readFileSync(files.broken,'utf8'),'{');
 assert.deepEqual(restoreProxy(j),[]);
 assert.equal(fs.readFileSync(files['-abc'],'utf8'),original);
});
test('a newly associated SSH profile is picked up without overwriting later edits',t=>{
 const [s,j]=setup(t);
 applyProxy(s,j,'http://127.0.0.1:1234');
 const files=withProfiles(s,{gpu:'{}',other:JSON.stringify({[route]:'auto'})},{
  'vscode-remote://ssh-remote+gpu/project':'gpu','vscode-remote://ssh-remote+other/work':'other'
 });
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.equal(document(files.gpu).data[route],'always');
 assert.equal(document(files.other).data[route],'always');
 fs.writeFileSync(files.gpu,JSON.stringify({[route]:'never'}));
 fs.writeFileSync(files.other,JSON.stringify({[route]:'always','editor.fontSize':17}));
 applyProxy(s,j,'http://127.0.0.1:5678');
 assert.equal(document(files.gpu).data[route],'never');
 assert.deepEqual(restoreProxy(j),[`profiles/gpu/${route}`]);
 assert.deepEqual(document(files.gpu).data,{[route]:'never'});
 assert.deepEqual(document(files.other).data,{[route]:'auto','editor.fontSize':17});
});
test('a shared user route does not rewrite individual profiles',t=>{
 const [s,j]=setup(t);
 fs.writeFileSync(s,JSON.stringify({'workbench.settings.applyToAllProfiles':[route]}));
 const {gpu}=withProfiles(s,{gpu:'{}'},{'vscode-remote://ssh-remote+gpu/work':'gpu'});
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.equal(document(s).data[route],'always');
 assert.deepEqual(document(gpu).data,{});
 restoreProxy(j);
});
test('Remote-SSH uses the local AgentService route across port changes and restores JSONC exactly',t=>{
 for(const value of [undefined,'auto','never','always']) {
  const [s,j]=setup(t);
  const original='{// user settings\n "editor.fontSize": 15,\n'+(value?` "${route}": "${value}",\n`:'')+'}\n';
  fs.writeFileSync(s,original);
  for(const port of [1234,4567]) {
   applyProxy(s,j,`http://127.0.0.1:${port}`);
   assert.equal(document(s).data[route],value==='never'?'never':'always');
  }
  assert.deepEqual(restoreProxy(j),[]);
  assert.equal(fs.readFileSync(s,'utf8'),original);
 }
});
test('upgrading a connected bridge adopts the remote route without losing the old undo snapshot',t=>{
 const [s,j]=setup(t);
 const proxy='http://127.0.0.1:1234';
 const originalText='{"editor.fontSize":16}';
 const appliedText=JSON.stringify({'editor.fontSize':16,'http.proxy':proxy});
 const entries={'http.proxy':{before:{exists:false},applied:{exists:true,value:proxy}}};
 fs.writeFileSync(s,appliedText);
 fs.writeFileSync(j,JSON.stringify({settings:s,originalText,appliedText,entries}));
 applyProxy(s,j,proxy);
 assert.equal(document(s).data[route],'always');
 assert.deepEqual(restoreProxy(j),[]);
 assert.equal(fs.readFileSync(s,'utf8'),originalText);
});
test('editing or removing the remote route does not pause the bridge or undo the user edit',t=>{
 for(const value of [undefined,'never','auto']) {
  const [s,j]=setup(t);
  fs.writeFileSync(s,'{}');
  applyProxy(s,j,'http://127.0.0.1:1234');
  fs.writeFileSync(s,JSON.stringify({...document(s).data,[route]:value,'editor.fontSize':17}));
  for(const port of [1234,4567]) {
   applyProxy(s,j,`http://127.0.0.1:${port}`);
   assert.equal(document(s).data[route],value);
   assert.equal(document(s).data['http.proxy'],`http://127.0.0.1:${port}`);
  }
  assert.deepEqual(restoreProxy(j),[]);
  assert.deepEqual(document(s).data,value?{[route]:value,'editor.fontSize':17}:{'editor.fontSize':17});
 }
});
test('an unwritable SSH profile is skipped without pausing the proxy',{skip:process.platform==='win32'||process.getuid?.()===0},t=>{
 const [s,j]=setup(t);
 const files=withProfiles(s,{gpu:'{}',ok:'{}'},{'vscode-remote://ssh-remote+gpu/w':'gpu','vscode-remote://ssh-remote+ok/w':'ok'});
 fs.chmodSync(path.dirname(files.gpu),0o555);
 try {
  assert.doesNotThrow(()=>applyProxy(s,j,'http://127.0.0.1:1234'));
 } finally { fs.chmodSync(path.dirname(files.gpu),0o755); }
 assert.equal(document(s).data['http.proxy'],'http://127.0.0.1:1234');
 assert.equal(document(s).data[route],'always');
 assert.deepEqual(document(files.gpu).data,{});
 assert.equal(document(files.ok).data[route],'always');
 const journal=JSON.parse(fs.readFileSync(j,'utf8'));
 assert.equal(typeof journal.remoteRouteSkipped.gpu,'string');
 assert.ok(!Object.hasOwn(journal.remoteProfiles,'gpu'));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(document(files.gpu).data,{});
 assert.deepEqual(restoreProxy(j),[]);
 assert.deepEqual(document(files.gpu).data,{});
});
test('a profile named __proto__ is neither written nor journaled',t=>{
 const [s,j]=setup(t);
 const user=path.dirname(s);
 const file=path.join(user,'profiles','__proto__','settings.json');
 fs.mkdirSync(path.dirname(file),{recursive:true});
 fs.writeFileSync(file,'{"editor.fontSize":14}');
 fs.mkdirSync(path.join(user,'globalStorage'),{recursive:true});
 fs.writeFileSync(path.join(user,'globalStorage','storage.json'),JSON.stringify({
  userDataProfiles:[{location:'__proto__'}],
  profileAssociations:{workspaces:{'vscode-remote://ssh-remote+h/w':'__proto__'}}
 }));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(document(file).data,{'editor.fontSize':14});
 const journal=JSON.parse(fs.readFileSync(j,'utf8'));
 assert.ok(!journal.remoteProfiles || !Object.hasOwn(journal.remoteProfiles,'__proto__'));
 assert.deepEqual(restoreProxy(j),[]);
 assert.deepEqual(document(file).data,{'editor.fontSize':14});
});
test('a profile named after an inherited object member is still managed and restored',t=>{
 const [s,j]=setup(t);
 const files=withProfiles(s,{constructor:'{}'},{'vscode-remote://ssh-remote+h/w':'constructor'});
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.equal(document(files.constructor).data[route],'always');
 assert.deepEqual(restoreProxy(j),[]);
 assert.deepEqual(document(files.constructor).data,{});
});
test('connect/disconnect restores typed settings, noProxy and comments',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{\n // my settings\n "http.noProxy": ["localhost"],\n "http.proxySupport":"override",\n "editor.fontSize":16,\n}\n');
 const original=document(s).data;
 applyProxy(s,j,'http://127.0.0.1:1234');assert.equal(document(s).data['http.proxy'],'http://127.0.0.1:1234');
 applyProxy(s,j,'http://127.0.0.1:4567');
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,original);assert.match(fs.readFileSync(s,'utf8'),/my settings/);
});
test('disconnect preserves user edits made while connected',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data=document(s).data;data['http.proxy']='http://localhost:8888';data['editor.fontSize']=20;fs.writeFileSync(s,JSON.stringify(data));
 assert.deepEqual(restoreProxy(j),['http.proxy']);assert.deepEqual(document(s).data,{'editor.fontSize':20,'http.proxy':'http://localhost:8888'});
});
test('unrelated settings edited while connected survive the next supervisor round',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data=document(s).data;data['editor.fontSize']=20;fs.writeFileSync(s,JSON.stringify(data));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(JSON.parse(JSON.parse(fs.readFileSync(j,'utf8')).originalText),{'editor.fontSize':20});
 applyProxy(s,j,'http://127.0.0.1:1234');assert.deepEqual(JSON.parse(JSON.parse(fs.readFileSync(j,'utf8')).originalText),{'editor.fontSize':20});
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,{'editor.fontSize':20});assert.ok(!fs.existsSync(j));
});
test('unrelated edits survive an engine restart on a new proxy port',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16,"editor.wordWrap":"off"}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data=document(s).data;data['editor.fontSize']=20;fs.writeFileSync(s,JSON.stringify(data));
 // supervisor re-applies the ready proxy on every engine start; a new port
 // rewrites the managed values in the same round as the pending edit.
 applyProxy(s,j,'http://127.0.0.1:4567');applyProxy(s,j,'http://127.0.0.1:4567');
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,{'editor.fontSize':20,'editor.wordWrap':'off'});assert.ok(!fs.existsSync(j));
});
test('connected mode keeps user direct routes but drops bridge-breaking bypasses',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"http.noProxy":["*.internal.example","*","*.cursor.sh","api2.cursor.sh","<local>"]}');
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(document(s).data['http.noProxy'],['*.internal.example','<local>']);
 assert.deepEqual(restoreProxy(j),[]);
 assert.deepEqual(document(s).data['http.noProxy'],['*.internal.example','*','*.cursor.sh','api2.cursor.sh','<local>']);
});
test('a journal from before the Kerberos fix restores the user value immediately',t=>{
 const [s,j]=setup(t);
 const original={'http.proxySupport':'override','http.noProxy':['localhost'],'editor.fontSize':16};
 const applied={...original,'http.proxy':'http://127.0.0.1:1234','http.proxyKerberosServicePrincipal':'http://127.0.0.1:1234','http.proxySupport':'on','cursor.general.disableHttp2':true,'http.experimental.systemCertificatesV2':true,'http.noProxy':[]};
 fs.writeFileSync(s,JSON.stringify(applied));
 const journal={settings:s,entries:{
  'http.proxy':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:1234'}},
  'http.proxyKerberosServicePrincipal':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:1234'}},
  'http.proxySupport':{before:{exists:true,value:'override'},applied:{exists:true,value:'on'}},
  'cursor.general.disableHttp2':{before:{exists:false},applied:{exists:true,value:true}},
  'http.experimental.systemCertificatesV2':{before:{exists:false},applied:{exists:true,value:true}},
  'http.noProxy':{before:{exists:true,value:['localhost']},applied:{exists:true,value:[]}}
 },originalText:JSON.stringify(original),appliedText:JSON.stringify(applied)};
 fs.writeFileSync(j,JSON.stringify(journal));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.ok(!('http.proxyKerberosServicePrincipal' in document(s).data));
 assert.deepEqual(document(s).data['http.noProxy'],['localhost']);
 assert.ok(!('http.proxyKerberosServicePrincipal' in JSON.parse(fs.readFileSync(j,'utf8')).entries));
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,original);assert.ok(!fs.existsSync(j));
});
test('an externally edited Kerberos value survives the upgrade',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data=document(s).data;data['http.proxyKerberosServicePrincipal']='HTTP/proxy.example.com';fs.writeFileSync(s,JSON.stringify(data));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.equal(document(s).data['http.proxyKerberosServicePrincipal'],'HTTP/proxy.example.com');
 assert.ok(!('http.proxyKerberosServicePrincipal' in JSON.parse(fs.readFileSync(j,'utf8')).entries));
 assert.deepEqual(restoreProxy(j),[]);
 assert.equal(document(s).data['http.proxyKerberosServicePrincipal'],'HTTP/proxy.example.com');
});
test('the Kerberos migration keeps unrelated edits made while connected',t=>{
 const [s,j]=setup(t);
 const original={'http.proxySupport':'override','editor.fontSize':16};
 const applied={...original,'http.proxy':'http://127.0.0.1:1234','http.proxyKerberosServicePrincipal':'http://127.0.0.1:1234','http.proxySupport':'on','cursor.general.disableHttp2':true,'http.experimental.systemCertificatesV2':true,'http.noProxy':[]};
 fs.writeFileSync(s,JSON.stringify(applied));
 fs.writeFileSync(j,JSON.stringify({settings:s,entries:{
  'http.proxy':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:1234'}},
  'http.proxyKerberosServicePrincipal':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:1234'}},
  'http.proxySupport':{before:{exists:true,value:'override'},applied:{exists:true,value:'on'}},
  'cursor.general.disableHttp2':{before:{exists:false},applied:{exists:true,value:true}},
  'http.experimental.systemCertificatesV2':{before:{exists:false},applied:{exists:true,value:true}},
  'http.noProxy':{before:{exists:false},applied:{exists:true,value:[]}}
 },originalText:JSON.stringify(original),appliedText:JSON.stringify(applied)}));
 const edited={...document(s).data,'editor.fontSize':20};fs.writeFileSync(s,JSON.stringify(edited));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(restoreProxy(j),[]);
 assert.deepEqual(document(s).data,{'http.proxySupport':'override','editor.fontSize':20});
});
test('reformatted managed values do not mask unrelated edits',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16,"http.noProxy":["localhost"]}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data={...document(s).data,'editor.fontSize':20};
 fs.writeFileSync(s,JSON.stringify(data).replace('"http.noProxy":["localhost"]','"http.noProxy":[ "localhost" ]'));
 // jsonc modify reflows "[ ]" to "[]", so this round rewrites the file even
 // though the managed value is semantically unchanged.
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,{'editor.fontSize':20,'http.noProxy':['localhost']});assert.ok(!fs.existsSync(j));
});
test('a journal left by an older bridge does not roll back edits on restore',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16}');applyProxy(s,j,'http://127.0.0.1:1234');
 const journal=JSON.parse(fs.readFileSync(j,'utf8'));
 const data=document(s).data;data['editor.fontSize']=20;fs.writeFileSync(s,JSON.stringify(data));
 // 0.2.53 refreshed appliedText without rebasing originalText; the first
 // restore after an upgrade must still keep the edit, not write back the
 // stale pre-takeover snapshot.
 journal.appliedText=fs.readFileSync(s,'utf8');fs.writeFileSync(j,JSON.stringify(journal));
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,{'editor.fontSize':20});assert.ok(!fs.existsSync(j));
});
test('external proxy change is not silently overwritten',t=>{
 const [s,j]=setup(t);applyProxy(s,j,'http://127.0.0.1:1234');const data=document(s).data;data['http.proxy']='http://localhost:8888';fs.writeFileSync(s,JSON.stringify(data));
 assert.throws(()=>applyProxy(s,j,'http://127.0.0.1:1234'),/externally/);assert.equal(document(s).data['http.proxy'],'http://localhost:8888');
});
test('external proxy change names the key and both values',t=>{
 const [s,j]=setup(t);applyProxy(s,j,'http://127.0.0.1:1234');const data=document(s).data;data['http.noProxy']=['127.0.0.1'];fs.writeFileSync(s,JSON.stringify(data));
 assert.throws(()=>applyProxy(s,j,'http://127.0.0.1:1234'),(error)=>{
  assert.match(error.message,/http\.noProxy/);
  assert.match(error.message,/127\.0\.0\.1/);
  return true;
 });
});
test('malformed settings stay intact and retain crash recovery journal',t=>{
 const [s,j]=setup(t);applyProxy(s,j,'http://127.0.0.1:1234');fs.writeFileSync(s,'{"broken"');
 assert.throws(()=>restoreProxy(j),/invalid/);assert.ok(fs.existsSync(j));assert.equal(fs.readFileSync(s,'utf8'),'{"broken"');
});
test('recovery is idempotent',t=>{const [s,j]=setup(t);applyProxy(s,j,'http://127.0.0.1:1234');restoreProxy(j);assert.deepEqual(restoreProxy(j),[]);});

test('auto protocol leaves Cursor protocol keys alone and retires old bridge pins', t => {
  const [s,j]=setup(t);
  const original={'editor.fontSize':16,'cursor.general.disableHttp2':false};
  const applied={...original,'http.proxy':'http://127.0.0.1:1234','http.proxySupport':'on','cursor.general.disableHttp2':true,'http.experimental.systemCertificatesV2':true,'http.noProxy':[]};
  fs.writeFileSync(s,JSON.stringify(applied));
  fs.writeFileSync(j,JSON.stringify({settings:s,entries:{
    'http.proxy':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:1234'}},
    'http.proxySupport':{before:{exists:false},applied:{exists:true,value:'on'}},
    'cursor.general.disableHttp2':{before:{exists:true,value:false},applied:{exists:true,value:true}},
    'http.experimental.systemCertificatesV2':{before:{exists:false},applied:{exists:true,value:true}},
    'http.noProxy':{before:{exists:false},applied:{exists:true,value:[]}}
  },originalText:JSON.stringify(original),appliedText:JSON.stringify(applied)}));
  applyProxy(s,j,'http://127.0.0.1:1234','auto');
  assert.equal(document(s).data['cursor.general.disableHttp2'],false,'auto restores the user value');
  assert.ok(!('cursor.general.disableHttp1SSE' in document(s).data));
  assert.ok(!('cursor.general.disableHttp2' in JSON.parse(fs.readFileSync(j,'utf8')).entries));
  assert.deepEqual(restoreProxy(j),[]);
  assert.deepEqual(document(s).data,original);
});

test('explicit protocols pin both Cursor keys and restore the original JSONC', t => {
  const expectations={
    'http1.1':{'cursor.general.disableHttp2':true,'cursor.general.disableHttp1SSE':false},
    'http1.0':{'cursor.general.disableHttp2':true,'cursor.general.disableHttp1SSE':true},
    http2:{'cursor.general.disableHttp2':false,'cursor.general.disableHttp1SSE':false}
  };
  for(const [protocol,keys] of Object.entries(expectations)) {
    const [s,j]=setup(t);
    const original='{\n // keep me\n "editor.fontSize": 16,\n}\n';
    fs.writeFileSync(s,original);
    applyProxy(s,j,'http://127.0.0.1:1234',protocol);
    const data=document(s).data;
    for(const [key,value] of Object.entries(keys)) assert.equal(data[key],value,`${protocol} ${key}`);
    assert.deepEqual(restoreProxy(j),[]);
    assert.equal(fs.readFileSync(s,'utf8'),original,`${protocol} restores JSONC verbatim`);
  }
});

test('switching protocol modes rewrites both keys and still restores the original', t => {
  const [s,j]=setup(t);
  fs.writeFileSync(s,'{"editor.fontSize":16}');
  applyProxy(s,j,'http://127.0.0.1:1234','http1.1');
  assert.deepEqual(document(s).data['cursor.general.disableHttp2'],true);
  assert.deepEqual(document(s).data['cursor.general.disableHttp1SSE'],false);
  applyProxy(s,j,'http://127.0.0.1:1234','http1.0');
  assert.deepEqual(document(s).data['cursor.general.disableHttp2'],true);
  assert.deepEqual(document(s).data['cursor.general.disableHttp1SSE'],true);
  applyProxy(s,j,'http://127.0.0.1:1234','http2');
  assert.deepEqual(document(s).data['cursor.general.disableHttp2'],false);
  assert.deepEqual(document(s).data['cursor.general.disableHttp1SSE'],false);
  applyProxy(s,j,'http://127.0.0.1:1234','auto');
  assert.ok(!('cursor.general.disableHttp2' in document(s).data));
  assert.ok(!('cursor.general.disableHttp1SSE' in document(s).data));
  assert.deepEqual(restoreProxy(j),[]);
  assert.deepEqual(document(s).data,{'editor.fontSize':16});
});

test('protocolFromSettings mirrors Grok Build HTTP Compatibility Mode', t => {
  assert.equal(protocolFromSettings({}), 'http2');
  assert.equal(protocolFromSettings({'cursor.general.disableHttp2': false}), 'http2');
  assert.equal(protocolFromSettings({'cursor.general.disableHttp2': true}), 'http1.1');
  assert.equal(protocolFromSettings({'cursor.general.disableHttp2': true, 'cursor.general.disableHttp1SSE': false}), 'http1.1');
  assert.equal(protocolFromSettings({'cursor.general.disableHttp2': true, 'cursor.general.disableHttp1SSE': true}), 'http1.0');
});

test('an externally edited protocol key pauses low-level applyProxy until adopted', t => {
  const [s,j]=setup(t);
  fs.writeFileSync(s,'{}');
  applyProxy(s,j,'http://127.0.0.1:1234','http2');
  const data=document(s).data;
  data['cursor.general.disableHttp2']=true;
  fs.writeFileSync(s,JSON.stringify(data));
  assert.throws(()=>applyProxy(s,j,'http://127.0.0.1:1234','http2'),/cursor\.general\.disableHttp2/);
});

test('adopting a protocol switch made in Grok Build keeps the user choice through restore', t => {
  const [s,j]=setup(t);
  fs.writeFileSync(s,'{\n // keep me\n "editor.fontSize": 16,\n}\n');
  applyProxy(s,j,'http://127.0.0.1:1234','http2');
  const data=document(s).data;
  data['cursor.general.disableHttp2']=true;
  data['cursor.general.disableHttp1SSE']=false;
  fs.writeFileSync(s,JSON.stringify(data,null,2));
  assert.equal(adoptExternalProtocol(s,j,'http2'),'http1.1');
  assert.doesNotThrow(()=>applyProxy(s,j,'http://127.0.0.1:1234','http1.1'));
  const journal=JSON.parse(fs.readFileSync(j,'utf8'));
  assert.deepEqual(journal.entries['cursor.general.disableHttp2'],{before:{exists:true,value:true},applied:{exists:true,value:true}});
  assert.deepEqual(journal.entries['cursor.general.disableHttp1SSE'],{before:{exists:true,value:false},applied:{exists:true,value:false}});
  assert.deepEqual(restoreProxy(j),[]);
  assert.deepEqual(document(s).data,{'editor.fontSize':16,'cursor.general.disableHttp2':true,'cursor.general.disableHttp1SSE':false});
});

test('auto mode leaves a protocol switch made in Grok Build untouched', t => {
  const [s,j]=setup(t);
  fs.writeFileSync(s,JSON.stringify({'cursor.general.disableHttp2':true,'cursor.general.disableHttp1SSE':true}));
  applyProxy(s,j,'http://127.0.0.1:1234','auto');
  assert.equal(adoptExternalProtocol(s,j,'auto'),null);
  assert.deepEqual(document(s).data,{'http.proxy':'http://127.0.0.1:1234','http.proxySupport':'on','http.experimental.systemCertificatesV2':true,'http.noProxy':[],'cursorAgentHost.remoteInferenceRoute':'always','cursor.general.disableHttp2':true,'cursor.general.disableHttp1SSE':true});
  assert.deepEqual(restoreProxy(j),[]);
  assert.deepEqual(document(s).data,{'cursor.general.disableHttp2':true,'cursor.general.disableHttp1SSE':true},'disconnect does not undo the user setting');
});
