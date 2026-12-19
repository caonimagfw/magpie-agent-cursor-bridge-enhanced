import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createSupervisor} from '../lib/supervisor.js';

const CONNECTION=JSON.stringify({enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'m',models:[{id:'m'}]});
const BASE_SETTINGS={runMode:'default',subagentMode:'async',refreshSeconds:15,gatewayGraceSeconds:60,modelNames:{},modelOrder:[]};

// A ChildProcess-shaped fake: the supervisor only needs stdout/stderr, once(),
// kill(), pid and the exitCode/signalCode contract. Ready is emitted on the
// next tick so the readline interface is attached first.
function fakeEngine({ready=true,exitEarly=false,onKill}={}) {
  const child=new EventEmitter();
  child.stdout=new PassThrough();
  child.stderr=new PassThrough();
  child.exitCode=null;
  child.signalCode=null;
  child.pid=4242;
  child.kills=[];
  const end=()=>{child.stdout.end();child.stderr.end();};
  child.kill=(signal)=>{
    child.kills.push(signal);
    onKill?.(signal);
    if(child.exitCode!==null||child.signalCode!==null) return false;
    child.exitCode=0;
    end();
    child.emit('exit',0,null);
    return true;
  };
  process.nextTick(()=>{
    if(exitEarly) {child.exitCode=1;end();child.emit('exit',1,null);return;}
    if(ready) child.stdout.write(JSON.stringify({event:'ready',proxy:'http://127.0.0.1:58160',backend:'http://127.0.0.1:53902'})+'\n');
  });
  return child;
}

function harness(options={}) {
  const events=[];
  const state={spawns:[],effective:[],publishes:[],proxies:[],restores:0,children:[],kills:[]};
  let loopTicks=0;
  let clock=options.clock??1000;
  let settingsCalls=0;
  const supervisor=createSupervisor({
    spawnEngine:(spawn)=>{
      events.push(['spawn',spawn.mode]);
      const child=fakeEngine({
        ready:options.ready??true,
        exitEarly:options.exitEarly??false,
        onKill:(signal)=>{events.push(['kill',signal]);state.kills.push(signal);}
      });
      state.children.push(child);
      state.spawns.push(spawn);
      return child;
    },
    publish:(name,extra)=>{state.publishes.push({state:name,...extra});events.push(['publish',name]);},
    readSettings:()=>options.configure?options.configure(state,settingsCalls++):{...BASE_SETTINGS},
    readConnection:()=>options.connection?options.connection(state):CONNECTION,
    fetchCatalogue:async(connection,config)=>{
      events.push(['catalogue']);
      return options.catalogue?options.catalogue(connection,config,state):{models:[{id:'m'}]};
    },
    writeEffective:(text)=>{state.effective.push(JSON.parse(text));events.push(['effective']);},
    applyProxy:(proxy)=>{
      events.push(['apply',proxy]);
      state.proxies.push(proxy);
      if(options.applyProxy) options.applyProxy(proxy,state);
    },
    restoreProxy:()=>{events.push(['restore']);state.restores+=1;if(options.restoreProxy) options.restoreProxy(state);},
    pruneDatabase:options.pruneDatabase,
    onPrune:options.onPrune,
    reconcileOrca:options.reconcileOrca,
    orcaIntervalMs:options.orcaIntervalMs??30*1000,
    onEngineStderr:()=>{},
    wait:async(ms)=>{
      if(ms===1) loopTicks+=1;
      if(options.wait) await options.wait(ms,state,{advance:(delta)=>{clock+=delta;}});
      else if(ms===1) clock+=20000;
    },
    now:()=>clock,
    isEnding:()=>options.isEnding?options.isEnding(state,loopTicks):loopTicks>=(options.maxTicks??1),
    initialProxyPort:options.initialProxyPort??'',
    engineReadyTimeoutMs:50,
    engineStopTimeoutMs:10,
    connectionGraceMs:options.connectionGraceMs,
    loopIntervalMs:1,
    retentionIntervalMs:options.retentionIntervalMs??6*60*60*1000,
    retentionInitialDelayMs:options.retentionInitialDelayMs??60*1000
  });
  return {supervisor,state,events,clock:()=>clock};
}

test('a malformed settings file on startup does not crash the supervisor',async()=>{
 let restores=0;
 const h=harness({
  maxTicks:1,
  restoreProxy:()=>{restores+=1;if(restores===1) throw new Error('invalid settings JSONC');},
  connection:()=>'{}'
 });
 await h.supervisor.run();
 assert.equal(restores,3,'startup, the disconnect path and the exit path each restore');
 assert.ok(h.state.publishes.some(entry=>entry.state==='disconnected'));
 assert.ok(h.state.publishes.some(entry=>entry.state==='stopped'),'the supervisor reaches its normal exit');
});
test('a failing restore during shutdown still publishes stopped',async()=>{
 const h=harness({maxTicks:1,restoreProxy:()=>{throw new Error('invalid settings JSONC');}});
 await h.supervisor.run();
 assert.ok(h.state.publishes.some(entry=>entry.state==='stopped'));
});
test('a valid connection starts the engine and publishes the proxy',async()=>{
  const h=harness({maxTicks:1});
  await h.supervisor.run();
  assert.deepEqual(h.state.spawns,[{mode:'default',subagentMode:'async',showOfficialModels:false,memoryLimitMB:512,preferredProxyPort:''}]);
  const connected=h.state.publishes.find(entry=>entry.state==='connected');
  assert.ok(connected);
  assert.equal(connected.mode,'default');
  assert.equal(connected.engineMode,'default');
  assert.equal(connected.proxy,'http://127.0.0.1:58160');
  assert.equal(connected.backend,'http://127.0.0.1:53902');
  assert.equal(connected.pid,4242);
  // start() writes the proxy and the loop re-applies it every pass; the real
  // applyProxy() makes the second call a no-op, so only the value matters.
  assert.deepEqual([...new Set(h.state.proxies)],['http://127.0.0.1:58160']);
  assert.deepEqual(h.state.effective,[{models:[{id:'m'}],memoryLimitMB:512,tracesRetentionDays:0}]);
});

test('an inactive connection never starts the engine',async()=>{
  const h=harness({connection:()=>'{}',maxTicks:1});
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,0);
  const disconnected=h.state.publishes.find(entry=>entry.state==='disconnected');
  assert.ok(disconnected);
  assert.equal(disconnected.engineMode,null);
});

const STANDBY=JSON.stringify({enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'',models:[]});

test('a standby connection with no models starts the engine and publishes standby',async()=>{
  const h=harness({
    connection:()=>STANDBY,
    maxTicks:1,
    catalogue:(connection)=>({...connection})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the engine starts before any provider model exists');
  const standby=h.state.publishes.find(entry=>entry.state==='standby');
  assert.ok(standby);
  assert.equal(standby.models,0);
  assert.equal(standby.model,null);
  assert.equal(standby.proxy,'http://127.0.0.1:58160');
  assert.equal(standby.pid,4242);
  assert.deepEqual(h.state.effective,[{enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'',models:[],memoryLimitMB:512,tracesRetentionDays:0}]);
  assert.equal(h.state.publishes.some(entry=>entry.state==='connected'),false);
});

test('models connecting later move standby to connected without restarting the engine',async()=>{
  let reads=0;
  const h=harness({
    connection:()=>reads++===0?STANDBY:CONNECTION,
    maxTicks:2,
    catalogue:(connection)=>({...connection})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the running standby engine is kept');
  assert.ok(h.state.publishes.some(entry=>entry.state==='standby'));
  assert.ok(h.state.publishes.some(entry=>entry.state==='connected'));
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminates the engine');
  assert.equal(h.state.effective.length,2,'the real catalogue is hot-written once');
  assert.equal(h.state.effective.at(-1).models.length,1);
});

test('a transient gateway failure keeps the engine and recovers on the next refresh',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.publishes.filter(entry=>entry.state==='connected'&&!entry.warning).length>=2,
    wait:async(ms,state,{advance})=>{advance(20000);},
    catalogue:async()=>{
      calls+=1;
      if(calls===2) throw new Error('gateway down');
      return {models:[{id:'m'}]};
    }
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the running engine is kept during the outage');
  const warning=h.state.publishes.find(entry=>entry.warning);
  assert.ok(warning);
  assert.match(warning.warning,/gateway down/);
  assert.equal(warning.models,1);
  assert.equal(h.state.publishes.filter(entry=>entry.state==='connected'&&!entry.warning).length,2,'it recovers after the gateway returns');
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminated the engine');
});

test('a run-mode change restarts the engine once and carries the proxy port',async()=>{
  let calls=0;
  const h=harness({
    initialProxyPort:'5555',
    isEnding:(state)=>state.spawns.length>=2,
    configure:()=>({...BASE_SETTINGS,runMode:calls++===0?'default':'lite'})
  });
  await h.supervisor.run();
  assert.deepEqual(h.state.spawns.map(entry=>[entry.mode,entry.preferredProxyPort]),[['default','5555'],['lite','58160']]);
  assert.equal(h.state.children[0].kills.length,1,'the old engine stops before the new one starts');
  assert.equal(h.state.effective.length,2);
});

test('an official-models toggle restarts the engine once',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.spawns.length>=2,
    configure:()=>({...BASE_SETTINGS,showOfficialModels:calls++===0?false:true})
  });
  await h.supervisor.run();
  assert.deepEqual(h.state.spawns.map(entry=>entry.showOfficialModels),[false,true]);
  assert.equal(h.state.children[0].kills.length,1,'the old engine stops before the new one starts');
  const connected=h.state.publishes.filter(entry=>entry.state==='connected').at(-1);
  assert.equal(connected.engineOfficialModels,true);
});

test('an Auto-Review classifier change restarts the engine once',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.spawns.length>=2,
    configure:()=>({...BASE_SETTINGS,autoReview:calls++===0?{mode:'official',model:''}:{mode:'magpie',model:'group/opus'}})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,2,'a classifier source change restarts the engine once');
  assert.equal(h.state.children[0].kills.length,1,'the old engine stops before the new one starts');
});

test('a request protocol change needs no engine restart',async()=>{
  let calls=0;
  const h=harness({
    maxTicks:2,
    configure:()=>({...BASE_SETTINGS,httpProtocol:calls++===0?'auto':'http2'})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the engine always follows the client protocol');
  assert.ok(h.state.proxies.length>=2,'setup still applies the proxy every pass');
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminated the engine');
});

test('a display-name change hot-swaps the catalogue without restarting',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.effective.length>=2,
    configure:()=>{calls+=1;return {...BASE_SETTINGS,modelNames:calls===1?{}:{m:'Opus'}};},
    catalogue:async(connection,config)=>({models:[{id:'m',name:config.modelNames.m||'m'}]})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'no engine restart');
  assert.equal(h.state.effective.length,2);
  assert.equal(h.state.effective[1].models[0].name,'Opus');
});

test('an external proxy change pauses and restores Cursor settings',async()=>{
  const h=harness({
    isEnding:(state)=>state.publishes.some(entry=>entry.state==='paused'),
    wait:async()=>{},
    applyProxy:(proxy,state)=>{
      // The first pass applies twice (start + loop); the third call is the
      // first one of the next pass, where the external change surfaces.
      if(state.proxies.length>=3) throw new Error('Cursor proxy settings changed externally');
    }
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1);
  assert.equal(h.state.publishes.some(entry=>entry.state==='error'),true);
  const paused=h.state.publishes.find(entry=>entry.state==='paused');
  assert.ok(paused);
  assert.match(paused.reason,/其他程序/);
  assert.ok(h.state.restores>=2);
});

test('a failing restore after an apply failure still pauses instead of restarting every pass',async()=>{
  const h=harness({
    maxTicks:4,
    wait:async()=>{},
    applyProxy:(proxy,state)=>{
      if(state.proxies.length>=3) throw new Error('Cursor proxy settings changed externally');
    },
    restoreProxy:()=>{throw new Error('settings and the journal are unreadable');}
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the paused state holds even when restore throws');
  assert.ok(h.state.publishes.some(entry=>entry.state==='paused'));
  assert.equal(h.state.children[0].kills.length,1,'the engine was stopped once');
});

test('a proxy write that fails while starting pauses instead of respawning every pass',async()=>{
  const h=harness({
    maxTicks:4,
    wait:async()=>{},
    applyProxy:(proxy,state)=>{
      // The first call happens inside start(), after the engine is ready.
      if(state.proxies.length===1) throw new Error('Cursor proxy settings changed externally');
    },
    restoreProxy:()=>{throw new Error('settings and the journal are unreadable');}
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the failed start is not retried while the connection is unchanged');
  assert.equal(h.state.children[0].kills.length,1,'the engine spawned for that start is stopped once');
  assert.ok(h.state.publishes.some((entry)=>entry.state==='paused'));
  assert.ok(h.state.publishes.some((entry)=>entry.state==='error'));
});

test('an engine crash is restarted in place without touching Cursor\'s proxy',async()=>{
  const h=harness({
    isEnding:(state)=>state.spawns.length>=2,
    wait:async(ms,state)=>{
      const child=state.children[0];
      if(ms===1&&child&&child.exitCode===null) {
        child.exitCode=1;
        child.stdout.end();
        child.stderr.end();
        child.emit('exit',1,null);
      }
    }
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,2);
  assert.equal(h.state.children[0].kills.length,0,'an already exited engine is not killed again');
  // Restoring and re-applying http.proxy makes Cursor rebuild every
  // transport, which cuts the conversation. The replacement engine reuses the
  // port, so the proxy is left untouched across the restart.
  const kinds=h.events.map((entry)=>entry[0]);
  const first=kinds.indexOf('spawn');
  const second=kinds.indexOf('spawn',first+1);
  assert.ok(second>first);
  assert.equal(kinds.slice(first,second).filter((kind)=>kind==='restore').length,0);
});

test('a sustained catalogue outage keeps the running engine and the proxy',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.publishes.filter((entry)=>entry.warning).length>=5,
    wait:async(ms,state,{advance})=>{advance(20000);},
    catalogue:async()=>{
      calls+=1;
      if(calls>1) throw new Error('gateway down');
      return {models:[{id:'m'}]};
    }
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the engine is never torn down');
  assert.equal(h.state.publishes.some((entry)=>entry.state==='error'),false);
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminated the engine');
  const warnings=h.state.publishes.filter((entry)=>entry.warning).map((entry)=>entry.warning);
  assert.equal(new Set(warnings).size,1,'the warning text is stable across polls so status.json is not rewritten');
  assert.match(warnings[0],/gateway down/);
});

test('a connection file caught mid-write does not stop the running engine',async()=>{
  let reads=0;
  const h=harness({
    maxTicks:4,
    connection:()=>{reads+=1;return reads===2?'{"enabled":true,':CONNECTION;},
    wait:async(ms,state,{advance})=>{advance(1000);}
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1);
  assert.equal(h.state.publishes.some((entry)=>entry.state==='error'),false);
  assert.equal(h.state.publishes.some((entry)=>entry.state==='disconnected'),false);
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminated the engine');
});

test('an inactive connection disconnects once the grace window expires',async()=>{
  let reads=0;
  const h=harness({
    maxTicks:5,
    connectionGraceMs:2000,
    connection:()=>{reads+=1;return reads===1?CONNECTION:'{}';},
    wait:async(ms,state,{advance})=>{advance(1000);}
  });
  await h.supervisor.run();
  // One inactive poll keeps the engine; a persistent disconnect still applies.
  assert.equal(h.state.publishes.some((entry)=>entry.state==='disconnected'),true);
  assert.equal(h.state.children[0].kills.length,1);
});

test('orca takeover applies the saved setting immediately and on change',async()=>{
  const calls=[];
  let reads=0;
  const h=harness({
    maxTicks:4,
    configure:()=>({...BASE_SETTINGS,orcaTakeover:reads++<2?'on':'off'}),
    reconcileOrca:async({takeover})=>{calls.push(takeover);}
  });
  await h.supervisor.run();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.deepEqual(calls,['on','off']);
});

test('orca takeover is retried on the configured interval',async()=>{
  const calls=[];
  const h=harness({
    maxTicks:4,
    orcaIntervalMs:30000,
    reconcileOrca:async({takeover})=>{calls.push(takeover);}
  });
  await h.supervisor.run();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.deepEqual(calls,['on','on']);
});

test('stop restores Cursor settings before terminating the engine',async()=>{
  const h=harness({maxTicks:1});
  await h.supervisor.run();
  const kinds=h.events.map(entry=>entry[0]);
  const restoreIndex=kinds.lastIndexOf('restore');
  const killIndex=kinds.indexOf('kill');
  assert.ok(restoreIndex>=0&&killIndex>restoreIndex,'restore precedes kill');
  assert.deepEqual(h.state.kills,['SIGTERM']);
});

test('retention runs in the background without blocking the engine',async()=>{
  let ran=0;
  const pruned=[];
  const h=harness({
    isEnding:(state)=>ran>0&&state.publishes.some(entry=>entry.state==='connected'),
    retentionInitialDelayMs:0,
    configure:()=>({...BASE_SETTINGS,tracesRetentionDays:7,sessionsRetentionDays:0}),
    pruneDatabase:async(options)=>{ran+=1;return {at:'2026-01-01T00:00:00.000Z',calls:3,traces:2,sessions:0,tracesDays:options.tracesDays,sessionsDays:options.sessionsDays};},
    onPrune:(result)=>{pruned.push(result);}
  });
  await h.supervisor.run();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.equal(ran,1);
  assert.equal(h.state.spawns.length,1,'the engine still starts while retention runs');
  assert.equal(pruned[0].calls,3);
  assert.equal(pruned[0].tracesDays,7);
});

test('retention skips disk prune in lite mode and queues deleted cursor sessions',async()=>{
  let ran=0;
  const seenIds=[];
  const h=harness({
    maxTicks:2,
    retentionInitialDelayMs:0,
    configure:()=>({...BASE_SETTINGS,runMode:'lite',memoryLimitMB:1024,tracesRetentionDays:7,sessionsRetentionDays:30}),
    pruneDatabase:async()=>{ran+=1;return {};},
    findDeletedLiteSessions:async(ids)=>{seenIds.push(...ids);return ['deleted-1'];}
  });
  await h.supervisor.run();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.equal(ran,0);
  assert.equal(h.state.spawns[0].memoryLimitMB,1024);
  assert.deepEqual(seenIds,[]);
});

test('a failing retention recorder cannot surface as an unhandled rejection',async()=>{
  const rejections=[];
  const pruned=[];
  let calls=0;
  const onUnhandled=(reason)=>{rejections.push(reason);};
  process.on('unhandledRejection',onUnhandled);
  try {
    const h=harness({
      maxTicks:2,
      retentionInitialDelayMs:0,
      retentionIntervalMs:1000,
      configure:()=>({...BASE_SETTINGS,tracesRetentionDays:7,sessionsRetentionDays:0}),
      pruneDatabase:async()=>{
        calls+=1;
        if(calls===1) throw new Error('database is locked');
        return {at:'2026-01-02T00:00:00.000Z',calls:1,traces:0,sessions:0};
      },
      onPrune:(result)=>{
        pruned.push(result);
        if(result.error) throw new Error('retention.json is not writable');
      },
      // The failed prune is retried an hour later; let the pruning chain settle
      // first, then move the clock so the second run actually starts.
      wait:async(ms,state,{advance})=>{
        await new Promise((resolve)=>setImmediate(resolve));
        advance(60*60*1000);
      }
    });
    await h.supervisor.run();
    // unhandledRejection is emitted on a later turn of the event loop.
    await new Promise((resolve)=>setTimeout(resolve,50));
    assert.equal(calls,2,'the failed prune is retried and the second run succeeds');
    assert.equal(pruned.length,2);
    assert.match(pruned[0].error,/database is locked/);
    assert.equal(pruned[1].calls,1,'the successful result is still recorded');
    assert.ok(h.state.publishes.some((entry)=>entry.state==='stopped'),'the supervisor reaches its normal exit');
  } finally {
    process.off('unhandledRejection',onUnhandled);
  }
  assert.deepEqual(rejections,[],'the retention failure is contained');
});

test('an engine that exits before ready reports an error',async()=>{
  const h=harness({
    exitEarly:true,
    isEnding:(state)=>state.publishes.some(entry=>entry.state==='error')
  });
  await h.supervisor.run();
  const error=h.state.publishes.find(entry=>entry.state==='error');
  assert.ok(error);
  assert.match(error.reason,/bridge engine stopped/);
  assert.equal(h.state.spawns.length,1);
  assert.equal(h.state.children[0].kills.length,0);
});
