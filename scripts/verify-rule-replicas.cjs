// Run against a dedicated empty Redis after building the gateway and limiter.
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const Redis = require('../packages/api-gateway/node_modules/ioredis');
const jwt = require('../packages/api-gateway/node_modules/jsonwebtoken');
const { createInternalServiceHeaders } = require('../packages/api-gateway/dist/utils/internal-service-auth');

const storeKey = 'rateforge:rules:active';

if (process.argv[2] === 'gateway') {
  // Rendezvous after each real gateway's GET, immediately before its first competing EVAL.
  let armed = false;
  process.on('message', message => {
    if (message === 'arm') { armed = true; process.send('armed'); }
  });
  const evaluate = Redis.prototype.eval;
  Redis.prototype.eval = async function (...args) {
    if (args[2] === storeKey && armed) {
      armed = false;
      process.send({ previous: args[3] });
      await once(process, 'message');
    }
    const result = await evaluate.apply(this, args);
    if (args[2] === storeKey && result === 0) process.send('conflict');
    return result;
  };
  require('../packages/api-gateway/dist/server');
} else if (process.argv[2] === 'limiter') {
  require('../packages/rate-limiter/dist/index');
} else {
  verify().catch(error => { console.error(error); process.exitCode = 1; });
}

async function until(check) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await sleep(75);
  }
  throw Error('Timed out waiting for ' + check);
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function verify() {
  const url = new URL(process.env.RATEFORGE_TEST_REDIS_URL);
  assert.equal(url.hostname, '127.0.0.1');
  const redis = new Redis(url.href);
  const children = [], sockets = new Set();
  let connected = true;
  const relay = net.createServer(socket => {
    if (!connected) return socket.destroy();
    const upstream = net.connect(Number(url.port), url.hostname);
    sockets.add(socket);
    socket.on('close', () => { sockets.delete(socket); upstream.destroy(); });
    upstream.on('close', () => socket.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rateforge-replicas-'));
  const seed = { id:'budget', endpointPattern:'/work', algorithm:'fixed_window',
    windowMs:60000, maxRequests:2, enabled:true };
  const secret = randomUUID();
  const token = jwt.sign({ userId:'operator', role:'admin' }, secret);
  const env = { ...process.env, NODE_ENV:'test', JWT_SECRET:secret, ADMIN_PASSPHRASE:secret,
    ALERT_WEBHOOK_URL:'', REDIS_URL:url.href };
  async function start(role, extra) {
    const reservation = net.createServer();
    const port = await listen(reservation);
    await new Promise(resolve => reservation.close(resolve));
    const child = fork(__filename, [role], { env:{ ...env, ...extra, PORT:String(port) },
      windowsHide:true, stdio:['ignore','ignore','inherit','ipc'] });
    children.push(child);
    const base = 'http://127.0.0.1:' + port;
    await until(async () => (await fetch(base+'/health')).ok);
    return { child, base };
  }
  function internal(server, route, body) {
    const method = body ? 'POST' : 'GET';
    return fetch(server.base+route, { method, headers:{'Content-Type':'application/json',
      ...createInternalServiceHeaders({service:'api-gateway',method,path:route,secret})},
      body:body && JSON.stringify(body) }).then(async response => {
      assert.equal(response.status,200); return response.json();
    });
  }
  const inspect = async server => (await internal(server,'/api/v1/rules')).data[0];
  const check = (server, user) => internal(server,'/api/v1/check',{clientId:user,
    identity:{userId:user,ip:'127.0.0.1',tier:'free'},method:'GET',endpoint:'/work',
    timestamp:Date.now(),algorithm:'token_bucket'});
  const edit = (gateway, rule) => fetch(gateway.base+'/api/v1/admin/rules',{method:'POST',
    headers:{authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify({rules:[rule]})}).then(response=>response.status);
  try {
    assert.equal(await redis.dbsize(),0,'Use a dedicated empty Redis instance');
    const port = await listen(relay);
    const a = await start('limiter',{}), b = await start('limiter',{REDIS_URL:'redis://127.0.0.1:'+port});
    const gateways = [];
    for (const name of ['one','two']) {
      const rulesPath = path.join(dir,name+'.json');
      fs.writeFileSync(rulesPath,JSON.stringify([seed]));
      gateways.push(await start('gateway',{RULES_PATH:rulesPath,RATE_LIMITER_URL:a.base}));
    }
    const converge = rule => until(async()=> (await Promise.all([inspect(a),inspect(b)]))
      .every(value=> value.id===rule.id && value.algorithm===rule.algorithm &&
        value.maxRequests===rule.maxRequests && value.description===rule.description &&
        !('counterGeneration' in value)));
    await converge(seed);
    assert.equal((await check(a,'warm')).remaining,1);
    assert.equal((await check(b,'warm')).remaining,0);
    assert.equal((await check(a,'warm')).allowed,false);
    const switched = {...seed,algorithm:'token_bucket',maxRequests:3};
    assert.equal(await edit(gateways[0],switched),201);
    await converge(switched);
    assert.equal((await check(b,'warm')).remaining,2);
    assert.equal((await check(a,'warm')).remaining,1);
    const described = {...switched,description:'same budget'};
    for (const gateway of gateways) {
      assert.equal(await edit(gateway,described),201);
      await converge(described);
    }
    assert.equal((await check(a,'warm')).remaining,0);
    assert.equal((await check(b,'warm')).allowed,false);
    console.log('PASS warmed fixed window to token bucket; description edit and identical retry retained shared balance');

    connected = false;
    for (const socket of sockets) socket.destroy();
    await until(async()=>!(await fetch(b.base+'/ready')).ok);
    assert.deepEqual(await inspect(b),described);
    let conflicts = 0;
    gateways.forEach(({child})=>child.on('message',m=>{ if(m==='conflict') conflicts++; }));
    await Promise.all(gateways.map(async ({child})=>{
      const ack=once(child,'message',{signal:AbortSignal.timeout(10000)});
      child.send('arm'); assert.equal((await ack)[0],'armed');
    }));
    const candidates=[{...described,maxRequests:4},{...described,maxRequests:6}];
    const waiting=gateways.map(({child})=>once(child,'message',{signal:AbortSignal.timeout(15000)}));
    const responses=Promise.all(gateways.map((g,i)=>edit(g,candidates[i])));
    const snapshots=await Promise.all(waiting);
    assert.equal(typeof snapshots[0][0].previous,'string');
    assert.equal(snapshots[0][0].previous,snapshots[1][0].previous);
    for (const {child} of gateways) child.send('release');
    assert.deepEqual(await responses,[201,201]);
    await until(async()=>conflicts===1);
    const [committed]=JSON.parse(await redis.get(storeKey));
    const winner=candidates.find(rule=>rule.maxRequests===committed.maxRequests);
    assert.ok(winner);
    assert.deepEqual(await inspect(b),described);
    connected=true;
    await converge(winner);
    assert.equal((await check(b,'warm')).remaining,winner.maxRequests-1);
    assert.equal((await check(a,'warm')).remaining,winner.maxRequests-2);
    console.log('PASS two gateway processes read identical pre-edit state, one CAS retry; disconnected limiter missed both writes, rejoined and shared winning budget');

    const before=await redis.get(storeKey);
    // Deny only the commit command in this dedicated Redis during the failed edit.
    await redis.acl('SETUSER','default','-set');
    try { assert.equal(await edit(gateways[0],seed),500); }
    finally { await redis.acl('SETUSER','default','+set'); }
    assert.equal(await redis.get(storeKey),before);
    for (const name of ['one','two']) assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,name+'.json'))),[seed]);
    console.log('PASS failed commit preserved snapshot; both bootstrap files unchanged');
  } finally {
    await Promise.all(children.map(async child=>{
      if(child.exitCode===null && !child.signalCode){const done=once(child,'exit');child.kill();await done;}
    }));
    for(const socket of sockets) socket.destroy();
    if(relay.listening) await new Promise(resolve=>relay.close(resolve));
    await redis.quit();
    for(const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir,name));
    fs.rmdirSync(dir);
  }
}
