#!/usr/bin/env node
// Full production Compose smoke test. All containers, networks, and volumes
// live under a fresh project name; service env_file points at a generated
// temporary file so the repository's .env is never loaded.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMP_PARENT = path.resolve(os.tmpdir());
const RUN_ID = crypto.randomUUID().replaceAll("-", "");
const PROJECT = `cloner-acceptance-${RUN_ID.slice(0, 12)}`;
const WORKER_FIXTURE_PATH = `/worker-fixture-${RUN_ID}`;
let WORKER_FIXTURE_IP = "";
let WORKER_FIXTURE_SUBNET = "";
let WORKER_FIXTURE_DYNAMIC_RANGE = "";
let WORKER_FIXTURE_BASE_URL = "";
let WORKER_FIXTURE_URL = "";
const RESTART_MARKER_PATH = `/tmp/cloner-api-restart-${RUN_ID}.json`;
const TEMP_ROOT = fs.mkdtempSync(path.join(TEMP_PARENT, `cloner-compose-verify-${RUN_ID}-`));
const COMPOSE_FILE = path.join(TEMP_ROOT, "compose.acceptance.yml");
const ENV_FILE = path.join(TEMP_ROOT, "acceptance.env");
const PROBE_FILE = path.join(TEMP_ROOT, "preview-compose-probe.mjs");
const WORKER_PROBE_FILE = path.join(TEMP_ROOT, "worker-compose-probe.mjs");
const API_RESTART_PROBE_FILE = path.join(TEMP_ROOT, "api-restart-probe.mjs");
const API_RESTART_VERIFY_FILE = path.join(TEMP_ROOT, "api-restart-verify.mjs");
const WORKER_FIXTURE_DIR = path.join(TEMP_ROOT, "fixture");
const WORKER_FIXTURE_FILE = path.join(WORKER_FIXTURE_DIR, "worker-fixture-server.mjs");
const WORKER_ENV_FILE = path.join(TEMP_ROOT, "worker-acceptance.env");
let composeUpInvoked = false;

const WORKER_FIXTURE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Project A Worker Fixture</title><style>body{margin:0;background:#f3f0e8;color:#20272d;font:16px Arial,sans-serif}header,main{max-width:900px;margin:auto;padding:32px}header{border-bottom:1px solid #c9c4b8}nav{display:flex;gap:12px}nav button.active{background:#173f46}main{padding-top:54px}h1{max-width:700px;font-size:48px;line-height:1.08}.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.card{padding:20px;background:#fff;border:1px solid #d9d5cb;border-radius:8px}button{padding:12px 16px;border:0;border-radius:5px;background:#245a62;color:white;font-size:16px}.route-content{min-height:180px;padding:20px;background:#fff;border:1px solid #d9d5cb;border-radius:8px}.route-content h2{margin-top:0}.research-list{line-height:1.8}@media(max-width:600px){header,main{padding:20px}h1{font-size:36px}.cards{grid-template-columns:1fr}}</style></head><body><header><nav aria-label="Primary navigation"><strong>Northstar</strong><button type="button" data-view="overview">Overview</button><button type="button" data-view="research">Research</button><button type="button" data-view="about">About</button></nav></header><main><p>WEBSITE INTELLIGENCE / FIXTURE</p><h1>Project A Worker Fixture</h1><p>A responsive production fixture with captured in-app navigation states.</p><div id="route-content" class="route-content"></div></main><script>var routeViews={overview:'<h2>Measured layout</h2><div class="cards"><article class="card"><h3>Overview metrics</h3><p>Spacing, type, and responsive structure are present in the source page.</p></article><article class="card"><h3>Research summary</h3><p>Use the captured primary navigation to switch views.</p></article></div>',research:'<h2>Research workspace</h2><p>Route state: research. The production worker must capture this distinct view and its responsive layout.</p><ul class="research-list"><li>Market structure</li><li>Quarterly outlook</li><li>Risk observations</li></ul>',about:'<h2>About Northstar</h2><p>Route state: about. This second navigation target verifies that exploration records more than one in-app transition.</p><p>Northstar builds clear tools for careful decisions.</p>'};function renderView(view){var selected=routeViews[view]?view:"overview";document.getElementById("route-content").innerHTML=routeViews[selected];document.querySelectorAll("nav [data-view]").forEach(function(button){button.classList.toggle("active",button.getAttribute("data-view")===selected);});}renderView("overview");document.addEventListener("click",function(event){var viewButton=event.target.closest("button[data-view]");if(!viewButton)return;var view=viewButton.getAttribute("data-view");history.pushState({view:view},"","#"+view);renderView(view);});window.addEventListener("popstate",function(){renderView(location.hash.slice(1));});</script></body></html>`;
const WORKER_RESTART_FIXTURE_HTML = WORKER_FIXTURE_HTML.replace(
  "</head>",
  `<script src="${WORKER_FIXTURE_PATH}"></script></head>`,
);

const WORKER_FIXTURE_SERVER = [
  "import http from 'node:http';",
  `const fixturePath=${JSON.stringify(WORKER_FIXTURE_PATH)};`,
  `const fixtureHtml=${JSON.stringify(WORKER_RESTART_FIXTURE_HTML)};`,
  String.raw`
let held=false;
let requestCount=0;
let releasedCount=0;
const pending=[];
const sendJson=(response,value)=>{response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(value));};
const server=http.createServer((request,response)=>{
 const pathname=(request.url||'').split('?')[0];
 if(pathname==='/__health')return sendJson(response,{ok:true});
 if(pathname==='/__stats')return sendJson(response,{held,requestCount,releasedCount,pending:pending.filter(item=>!item.response.destroyed).length});
 if(pathname==='/__hold'){held=true;return sendJson(response,{ok:true,held});}
 if(pathname==='/__release'){
  held=false;
  for(const item of pending.splice(0)){item.release();releasedCount++;}
  return sendJson(response,{ok:true,held,pending:0,releasedCount});
 }
 if(pathname!==fixturePath){response.writeHead(pathname==='/favicon.ico'?204:404);response.end();return;}
 requestCount++;
 const scriptRequest=request.headers['sec-fetch-dest']==='script'||!String(request.headers.accept||'').includes('text/html');
 if(scriptRequest){
  const javascript='window.fixtureScriptReady=true;';
  response.writeHead(200,{'content-type':'application/javascript; charset=utf-8','cache-control':'no-store'});
  if(held){
   response.flushHeaders();
   const heartbeat=setInterval(()=>{
    if(response.destroyed||response.writableEnded){clearInterval(heartbeat);return;}
    response.write('/* fixture-held */\n');
   },5000);
   response.once('close',()=>clearInterval(heartbeat));
   pending.push({response,release:()=>{
    clearInterval(heartbeat);
    if(!response.destroyed&&!response.writableEnded)response.end(javascript);
   }});
   return;
  }
  response.end(javascript);
  return;
 }
 response.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
 response.end(fixtureHtml);
});
server.listen(41981,'0.0.0.0');`,
].join("\n");

function run(cmd, args, { timeout = 120_000, env = {} } = {}) {
  return spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout,
    env: { ...process.env, ...env },
    maxBuffer: 16 * 1024 * 1024,
  });
}

function requireSuccess(result, label) {
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim().slice(-7000);
    throw new Error(`${label} failed${detail ? `: ${detail}` : ""}`);
  }
}

function composeArgs() {
  return [
    "compose",
    "--project-name", PROJECT,
    "--file", COMPOSE_FILE,
    "--env-file", ENV_FILE,
  ];
}

function assertLoopbackSafeDockerEngine() {
  const result = run("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 30_000 });
  requireSuccess(result, "reading the Docker Engine version");
  const match = result.stdout.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  assert.ok(match, `unrecognized Docker Engine version: ${result.stdout.trim()}`);
  const [major, minor] = match.slice(1, 3).map(Number);
  assert.ok(
    major > 28 || (major === 28 && minor >= 0),
    `Docker Engine ${result.stdout.trim()} predates the supported loopback-publishing security floor (28.0.0)`,
  );
  console.log(`PASS Docker Engine loopback-publishing floor — ${result.stdout.trim()} (>= 28.0.0)`);
}

function projectResources() {
  const labels = ["--filter", `label=com.docker.compose.project=${PROJECT}`];
  const containers = run("docker", ["ps", "-aq", ...labels], { timeout: 30_000 });
  requireSuccess(containers, "listing project containers");
  const volumes = run("docker", ["volume", "ls", "-q", ...labels], { timeout: 30_000 });
  requireSuccess(volumes, "listing project volumes");
  return {
    containers: containers.stdout.trim().split(/\s+/).filter(Boolean),
    volumes: volumes.stdout.trim().split(/\s+/).filter(Boolean),
  };
}

function assertOwnedProjectResources(resources) {
  for (const id of resources.containers) {
    const inspect = run("docker", ["inspect", id], { timeout: 30_000 });
    requireSuccess(inspect, "inspecting project container");
    const container = JSON.parse(inspect.stdout)[0];
    assert.equal(
      container.Config.Labels?.["com.docker.compose.project"],
      PROJECT,
      "refusing cleanup because a container is not owned by this test project",
    );
  }
  for (const name of resources.volumes) {
    const inspect = run("docker", ["volume", "inspect", name], { timeout: 30_000 });
    requireSuccess(inspect, "inspecting project volume");
    const volume = JSON.parse(inspect.stdout)[0];
    assert.equal(
      volume.Labels?.["com.docker.compose.project"],
      PROJECT,
      "refusing cleanup because a volume is not owned by this test project",
    );
  }
}

function ipv4CidrRange(cidr) {
  const [address, prefixText] = String(cidr || "").split("/");
  const octets = address?.split(".").map(Number);
  const prefix = Number(prefixText);
  if (
    octets?.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255) ||
    !Number.isInteger(prefix) || prefix < 0 || prefix > 32
  ) return null;
  const value = octets.reduce((total, octet) => total * 256 + octet, 0);
  const size = 2 ** (32 - prefix);
  const first = Math.floor(value / size) * size;
  return { first, last: first + size - 1 };
}

function chooseFixtureNetwork() {
  const listed = run("docker", ["network", "ls", "-q"], { timeout: 30_000 });
  requireSuccess(listed, "listing Docker networks before reserving the fixture address");
  const occupied = [];
  for (const id of listed.stdout.trim().split(/\s+/).filter(Boolean)) {
    const inspected = run("docker", ["network", "inspect", id], { timeout: 30_000 });
    requireSuccess(inspected, "checking Docker network address ranges");
    const network = JSON.parse(inspected.stdout)[0];
    for (const config of network.IPAM?.Config || []) {
      const range = ipv4CidrRange(config.Subnet);
      if (range) occupied.push(range);
    }
  }

  for (let attempt = 0; attempt < 4096; attempt++) {
    const entropy = crypto.randomBytes(2);
    const second = 16 + (entropy[0] % 16);
    const third = entropy[1];
    const subnet = `172.${second}.${third}.0/24`;
    const candidate = ipv4CidrRange(subnet);
    if (!candidate || occupied.some((range) => candidate.first <= range.last && range.first <= candidate.last)) continue;
    return {
      subnet,
      address: `172.${second}.${third}.10`,
      dynamicRange: `172.${second}.${third}.128/25`,
    };
  }
  throw new Error("could not reserve a non-overlapping internal IPv4 subnet for the fixture");
}

function writeIsolatedComposeFiles() {
  const fixtureNetwork = chooseFixtureNetwork();
  WORKER_FIXTURE_IP = fixtureNetwork.address;
  WORKER_FIXTURE_SUBNET = fixtureNetwork.subnet;
  WORKER_FIXTURE_DYNAMIC_RANGE = fixtureNetwork.dynamicRange;
  WORKER_FIXTURE_BASE_URL = `http://${WORKER_FIXTURE_IP}:41981`;
  WORKER_FIXTURE_URL = `${WORKER_FIXTURE_BASE_URL}${WORKER_FIXTURE_PATH}`;
  const source = fs.readFileSync(path.join(ROOT, "docker-compose.prod.yml"), "utf8");
  const contextCount = source.match(/context: \./g)?.length || 0;
  const envFileCount = source.match(/path: \.env/g)?.length || 0;
  assert.ok(contextCount >= 3, "expected the production app build contexts");
  assert.ok(envFileCount >= 3, "expected production services to use env_file");

  const absoluteContext = ROOT.replaceAll("\\", "/").replaceAll('"', '\\"');
  let isolatedCompose = source
    .replaceAll("context: .", `context: "${absoluteContext}"`)
    .replaceAll("path: .env", "path: acceptance.env");
  const workerStart = isolatedCompose.indexOf("\n  worker:\n");
  const networkStart = isolatedCompose.indexOf("\nnetworks:\n", workerStart);
  assert.ok(workerStart >= 0 && networkStart > workerStart, "expected the production worker and network sections");
  const workerService = isolatedCompose.slice(workerStart, networkStart);
  const workerEnvMarker = "    env_file:\n      - path: acceptance.env\n        required: false";
  assert.equal(workerService.split(workerEnvMarker).length - 1, 1, "expected the worker's generated environment file");
  const isolatedWorker = workerService.replace(
    workerEnvMarker,
    `${workerEnvMarker}\n      - path: worker-acceptance.env\n        required: false`,
  );
  isolatedCompose = isolatedCompose.slice(0, workerStart) + isolatedWorker + isolatedCompose.slice(networkStart);
  const fixturePath = WORKER_FIXTURE_DIR.replaceAll("\\", "/").replaceAll('"', '\\"');
  const fixtureServiceStart = isolatedCompose.indexOf("\nnetworks:\n");
  assert.ok(fixtureServiceStart >= 0, "expected the production Compose network section");
  const fixtureService = `
  worker-fixture:
    image: cloner-platform:latest
    init: true
    read_only: true
    command: ["node", "/fixture/worker-fixture-server.mjs"]
    volumes:
      - type: bind
        source: "${fixturePath}"
        target: /fixture
        read_only: true
    healthcheck:
      test: ["CMD", "node", "--input-type=module", "-e", "fetch('http://127.0.0.1:41981/__health').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"]
      interval: 2s
      timeout: 2s
      retries: 15
    networks:
      cloner:
        ipv4_address: ${WORKER_FIXTURE_IP}
`;
  isolatedCompose = isolatedCompose.slice(0, fixtureServiceStart) + fixtureService + isolatedCompose.slice(fixtureServiceStart);
  const networkMarker = "\nnetworks:\n  cloner:\n";
  assert.equal(isolatedCompose.split(networkMarker).length - 1, 1, "expected the production application network");
  isolatedCompose = isolatedCompose.replace(
    networkMarker,
    `\nnetworks:\n  cloner:\n    internal: true\n    ipam:\n      config:\n        - subnet: ${WORKER_FIXTURE_SUBNET}\n          ip_range: ${WORKER_FIXTURE_DYNAMIC_RANGE}\n`,
  );
  fs.writeFileSync(COMPOSE_FILE, isolatedCompose, { encoding: "utf8", flag: "wx" });
  fs.mkdirSync(WORKER_FIXTURE_DIR);
  fs.writeFileSync(WORKER_FIXTURE_FILE, WORKER_FIXTURE_SERVER, { encoding: "utf8", flag: "wx" });

  const dbPassword = `test-${RUN_ID}`;
  const encryptionKey = crypto.randomBytes(32).toString("base64");
  const env = [
    "POSTGRES_USER=cloner",
    `POSTGRES_PASSWORD=${dbPassword}`,
    "POSTGRES_DB=cloner",
    "PGUSER=cloner",
    `PGPASSWORD=${dbPassword}`,
    "PGDATABASE=cloner",
    "PGHOST=postgres",
    "PGPORT=5432",
    `CLONER_CREDENTIAL_ENCRYPTION_KEY=${encryptionKey}`,
    `CLONER_PRIVATE_TARGET_URL_ALLOWLIST=${WORKER_FIXTURE_URL}`,
    "PORT=41980",
  ].join("\n") + "\n";
  fs.writeFileSync(ENV_FILE, env, { encoding: "utf8", flag: "wx", mode: 0o600 });
  fs.writeFileSync(WORKER_ENV_FILE, `CLONER_PRIVATE_TARGET_URL_ALLOWLIST=${WORKER_FIXTURE_URL}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
}

function validateComposeTopology() {
  const configResult = run("docker", [...composeArgs(), "config", "-q"], { timeout: 30_000 });
  requireSuccess(configResult, "isolated production Compose config");
  const jsonResult = run("docker", [...composeArgs(), "config", "--format", "json"], { timeout: 30_000 });
  requireSuccess(jsonResult, "reading isolated production Compose config");
  const config = JSON.parse(jsonResult.stdout);
  const renderer = config.services["preview-renderer"];
  const api = config.services.api;
  const workerFixture = config.services["worker-fixture"];
  const fixtureNetwork = workerFixture.networks?.cloner || {};
  const fixtureIpam = config.networks.cloner.ipam?.config?.[0] || {};
  const apiIpc = api.volumes.find((volume) => volume.target === "/run/cloner-preview");
  const apiContent = api.volumes.find((volume) => volume.target === "/app/preview-content");
  const rendererContent = renderer.volumes.find((volume) => volume.target === "/app/preview-content");
  const projectVolumePrefix = `${PROJECT}_`;
  const volumeNames = Object.values(config.volumes).map((volume) => volume.name);

  assert.equal(config.name, PROJECT);
  assert.equal(config.networks.cloner.internal, true);
  assert.equal(fixtureIpam.subnet, WORKER_FIXTURE_SUBNET);
  assert.equal(fixtureIpam.ip_range, WORKER_FIXTURE_DYNAMIC_RANGE);
  assert.equal(fixtureNetwork.ipv4_address, WORKER_FIXTURE_IP);
  assert.equal(renderer.network_mode, "none");
  assert.equal(renderer.read_only, true);
  assert.equal(Number(renderer.mem_limit), 3 * 1024 ** 3);
  assert.equal(Number(renderer.cpus), 2);
  assert.equal(renderer.pids_limit, 512);
  assert.equal(rendererContent?.read_only, true);
  assert.equal(apiIpc?.read_only, true);
  assert.notEqual(apiContent?.read_only, true);
  assert.equal(workerFixture.read_only, true);
  assert.equal(workerFixture.ports, undefined);
  assert.ok(workerFixture.volumes.some((volume) => volume.target === "/fixture" && volume.read_only));
  assert.equal(volumeNames.length >= 6, true);
  assert.ok(volumeNames.every((name) => name.startsWith(projectVolumePrefix)));
  assert.equal(
    renderer.volumes.some((volume) => ["/app/artifacts", "/app/platform-data"].includes(volume.target)),
    false,
  );
  assert.equal(api.ports?.length, 1, "production Compose must publish exactly one API port");
  assert.equal(api.ports[0].host_ip, "127.0.0.1", "the checked-in production API port must be loopback-only");
  assert.equal(api.ports[0].target, 4180);
  assert.equal(api.ports[0].protocol, "tcp");
  const generatedCompose = fs.readFileSync(COMPOSE_FILE, "utf8");
  assert.match(generatedCompose, /path: worker-acceptance\.env/);
  console.log("PASS isolated Compose config and unique volume namespace");
}

function serviceStates() {
  const ids = run("docker", [...composeArgs(), "ps", "-aq"], { timeout: 30_000 });
  requireSuccess(ids, "listing Compose containers");
  const rows = [];
  for (const id of ids.stdout.trim().split(/\s+/).filter(Boolean)) {
    const result = run("docker", ["inspect", id], { timeout: 30_000 });
    requireSuccess(result, "inspecting Compose container state");
    const container = JSON.parse(result.stdout)[0];
    rows.push({
      service: container.Config.Labels?.["com.docker.compose.service"],
      state: container.State.Status,
      health: container.State.Health?.Status || "",
      exitCode: container.State.ExitCode,
    });
  }
  return rows;
}

async function waitForServices(timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  const required = ["postgres", "redis", "api", "preview-renderer", "worker", "worker-fixture"];
  while (Date.now() < deadline) {
    const rows = serviceStates();
    const ready = required.every((service) => {
      const item = rows.find((row) => row.service === service);
      if (!item || item.state !== "running") return false;
      return !["postgres", "redis", "api", "preview-renderer", "worker-fixture"].includes(service) ||
        item.health === "healthy";
    });
    const migration = rows.find((row) => row.service === "migrator");
    if (ready && migration?.state === "exited" && migration.exitCode === 0) return rows;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`production Compose readiness timeout: ${JSON.stringify(serviceStates())}`);
}

const WORKER_PROBE = String.raw`import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST=process.env.CLONER_TEST_FIXTURE_URL||'';
delete process.env.CLONER_QUEUE_BACKEND;
assert.ok(fs.existsSync(path.join(process.cwd(),'scripts','compare-clone.mjs')),'production runtime must package the visual comparator');
let platform=null;
let base=null;
let taskId=null;
let personalTaskId=null;
let activeTaskId=null;
let bearer=null;
let orgId=null;
try{
 if(!process.env.REDIS_URL)throw new Error('isolated production worker probe has no Redis URL');
 if(!process.env.CLONER_TEST_FIXTURE_URL)throw new Error('isolated production worker probe has no fixture URL');
 const auth=await import('file:///app/src/auth/auth-service.js');
 const tenants=await import('file:///app/src/database/tenant-repository.js');
  const taskRepo=await import('file:///app/src/database/task-repository.js');
 const email='compose-worker-'+Date.now()+'@example.invalid';
 const secret='Compose-worker-fixture-'+Date.now()+'!';
 const owner=await auth.registerUser(email,secret);
 bearer=(await auth.loginUser(email,secret)).token;
 const organization=await tenants.createOrganization({
  name:'Compose worker fixture',
  slug:'compose-worker-'+Date.now(),
  ownerUserId:owner.id,
 });
 orgId=organization.id;
 const {startPlatform}=await import('file:///app/src/platform/server.js');
 const exploration=await import('file:///app/src/platform/exploration-runner.js');
 const platformQueue=(await import('file:///app/src/queues/clone-queue.js')).getCloneQueue();
 await platformQueue.ready;
 assert.equal(platformQueue.backend,'bullmq','temporary API probe must submit through Redis/BullMQ');
 platform=await startPlatform({port:0});
 base='http://127.0.0.1:'+platform.port;
 const created=await fetch(base+'/api/tasks',{
  method:'POST',
  headers:{origin:base,'content-type':'application/json',authorization:'Bearer '+bearer,'x-org-id':orgId},
  body:JSON.stringify({url:process.env.CLONER_TEST_FIXTURE_URL,pipeline:'v2',targetAuthorization:{authorized:true,scope:'full-site'}}),
 });
 const createdBody=await created.json().catch(()=>({}));
 if(created.status!==200||!createdBody.id)throw new Error('temporary API clone submission failed: '+created.status+' '+JSON.stringify(createdBody));
 taskId=createdBody.id;
 const terminal=new Set(['completed','completed_with_limitations','error','cancelled']);
 const deadline=Date.now()+150000;
 let task=null;
 let sawRunningArtifactsDir=false;
 while(Date.now()<deadline){
  const response=await fetch(base+'/api/tasks/'+encodeURIComponent(taskId),{
   headers:{authorization:'Bearer '+bearer,'x-org-id':orgId},
  });
  if(response.status!==200)throw new Error('temporary API task status returned '+response.status);
  task=await response.json();
  if(task.status==='exploring'&&task.artifactsDir)sawRunningArtifactsDir=true;
  if(terminal.has(task.status))break;
  await new Promise(resolve=>setTimeout(resolve,500));
 }
 if(!task||!terminal.has(task.status)){
  throw new Error('Redis worker clone did not reach a terminal state within 150 seconds: '+JSON.stringify(exploration.getExplorationJob(taskId)));
 }
 if(!['completed','completed_with_limitations'].includes(task.status)){
  throw new Error('Redis worker clone reached an unsuccessful terminal state '+task.status+': '+JSON.stringify(exploration.getExplorationJob(taskId)).slice(0,5000));
 }
 assert.equal(task.pipeline,'v2');
 assert.ok(task.artifactsDir,'completed task must expose its artifacts directory');
 assert.ok(sawRunningArtifactsDir,'producer must receive the org-scoped artifact path before exploration finishes');
 assert.ok(task.reconstruction?.pages>0,'completed task must report generated reconstruction files');
 assert.equal(task.status,task.verification?.passed?'completed':'completed_with_limitations','pipeline status must agree with the persisted verifier verdict');
 assert.ok(Array.isArray(task.verification?.stages)&&task.verification.stages.length>0,'task response must retain verification stages');
 const artifactsDir=path.resolve(task.artifactsDir);
 assert.equal(path.dirname(artifactsDir),path.join(process.cwd(),'artifacts',orgId),'org-owned evidence must use its tenant-scoped path');
 const manifestPath=path.join(artifactsDir,'manifest.json');
 const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
 assert.equal(manifest.lifecycle?.orgId,orgId,'org-owned lifecycle marker must match the directory tenant');
 assert.ok(Array.isArray(manifest.pages)&&manifest.pages.length>=3,'worker must persist primary plus distinct in-app route-state pages');
 const capturedStatePages=manifest.pages.filter(page=>page.stateOf==='page-001');
 assert.ok(capturedStatePages.length>=2,'worker must capture at least two in-app route states');
 const capturedStateLabels=capturedStatePages.map(page=>String(page.state||'')).join(' | ');
 assert.match(capturedStateLabels,/Research/i,'worker must capture the Research navigation state');
 assert.match(capturedStateLabels,/About/i,'worker must capture the About navigation state');
 const stateGraph=JSON.parse(fs.readFileSync(path.join(artifactsDir,'graph','states.json'),'utf8'));
 const successfulStateTransitions=(stateGraph.edges||[]).filter(edge=>
  edge.success===true&&String(edge.action||'').toLowerCase()==='click'&&
  String(edge.expected||'').toLowerCase().includes('in-app view switch'));
 assert.ok(successfulStateTransitions.length>=2,'state graph must retain successful click evidence for both route-state transitions');
 const pageId=manifest.pages[0]?.pageId;
 assert.ok(pageId,'captured page evidence must include a page id');
 assert.ok(fs.statSync(path.join(artifactsDir,'pages',pageId,'screenshot-viewport.png')).size>1000,'worker must persist a real source screenshot');
 for(const statePage of capturedStatePages){
  assert.ok(fs.statSync(path.join(artifactsDir,'pages',statePage.pageId,'screenshot-viewport.png')).size>1000,'each in-app state must persist its own source screenshot');
  const stateResponsive=JSON.parse(fs.readFileSync(path.join(artifactsDir,'pages',statePage.pageId,'responsive.json'),'utf8'));
  assert.ok((stateResponsive.captures||[]).length>=2,'each in-app state must persist tablet and mobile evidence');
 }
 const projectDir=artifactsDir+'-project';
 const projectHtml=fs.readFileSync(path.join(projectDir,'index.html'),'utf8');
 assert.match(projectHtml,/Project A Worker Fixture/i,'reconstructed output must retain the fixture page identity');
 const walkFiles=(directory)=>fs.readdirSync(directory,{withFileTypes:true}).flatMap(entry=>{
  const full=path.join(directory,entry.name);
  return entry.isDirectory()?walkFiles(full):entry.isFile()?[full]:[];
 });
 const generatedCss=walkFiles(projectDir).filter(file=>file.endsWith('.css')).map(file=>{
  const text=fs.readFileSync(file,'utf8');
  return {file:path.relative(projectDir,file).split(path.sep).join('/'),bytes:Buffer.byteLength(text),mediaQueries:[...text.matchAll(/@media[^{]*/g)].map(match=>match[0].trim()),responsiveExcerpt:text.includes('@media')?text.slice(Math.max(0,text.indexOf('@media')-120),Math.min(text.length,text.indexOf('@media')+1200)):null};
 });
 const generatedHtmlFiles=walkFiles(projectDir).filter(file=>file.endsWith('.html'));
 const generatedHtmlText=generatedHtmlFiles.map(file=>fs.readFileSync(file,'utf8')).join('\n');
 assert.ok(generatedHtmlFiles.length>=3,'reconstruction must emit separate local pages for the primary and captured states');
 assert.match(generatedHtmlText,/Research workspace/i,'generated project must retain the Research state content');
 assert.match(generatedHtmlText,/About Northstar/i,'generated project must retain the About state content');
 const responsivePath=path.join(artifactsDir,'pages',pageId,'responsive.json');
 const responsive=JSON.parse(fs.readFileSync(responsivePath,'utf8'));
 const responsiveCaptures=(responsive.captures||[]).map(capture=>({viewport:capture.viewport||null,width:capture.width,height:capture.height,elements:Array.isArray(capture.elements)?capture.elements.length:0}));
 console.log('production-compose-worker-responsive-evidence='+JSON.stringify({viewportSpecs:manifest.configuration.viewportSpecs,responsiveCaptures,generatedCss}));
 const archive=path.join(artifactsDir,'export.zip');
 assert.ok(fs.statSync(archive).size>0,'successful v2 worker run must finalize a non-empty export archive');
 const verificationPath=path.join(artifactsDir,'_reference','verification.json');
 assert.ok(fs.existsSync(verificationPath),'worker must persist its independent verification report');
 const verifierReport=JSON.parse(fs.readFileSync(verificationPath,'utf8'));
 const comparisonPath=path.join(artifactsDir,'_reference','comparison.txt');
 const visualFailures=(task.verification.acceptance?.visualEvidence?.failures||[]).map(({pageId,viewport,geometry,missingElements,extraElements,missing,extra,checks})=>({pageId,viewport,geometry,missingElements,extraElements,missing,extra,checks}));
 const acceptance=task.verification.acceptance||{};
 const interactionEvidence=acceptance.interactionEvidence||{};
 const flowMatrix=interactionEvidence.flowMatrix||{};
 if(task.verification.passed!==true){
  console.error('production-compose-worker-verification-failure='+JSON.stringify({
   status:task.status,
   failedStages:acceptance.failedStages||[],
   unverifiedChecks:acceptance.unverifiedChecks||[],
   stages:(task.verification.stages||[]).map(stage=>({
    stage:stage.stage,passed:stage.passed,
    failed:(stage.checks||[]).filter(check=>check?.ok===false).map(check=>({name:check.name,detail:String(check.detail||'').slice(0,160)})).slice(0,8),
    unverified:(stage.checks||[]).filter(check=>check?.ok===null||check?.skipped===true).map(check=>check.name).slice(0,8),
   })),
   flows:{total:flowMatrix.total,passed:flowMatrix.passed,failed:flowMatrix.failed,unverified:flowMatrix.unverified,error:flowMatrix.error},
   visual:{
    passed:acceptance.visualEvidence?.passed,
    expected:acceptance.visualEvidence?.expected,
    measured:acceptance.visualEvidence?.measured,
    limitations:acceptance.visualEvidence?.limitations||[],
    failures:(acceptance.visualEvidence?.failures||[]).slice(0,4).map(failure=>({
     pageId:failure.pageId,viewport:failure.viewport,checks:failure.checks,
     geometry:{mismatched:failure.geometry?.mismatched,meanErrorPx:failure.geometry?.meanErrorPx,worstDeltas:(failure.geometry?.worstDeltas||[]).slice(0,2)},
     missing:failure.missing?.slice(0,2),extra:failure.extra?.slice(0,2),
    })),
   },
   limitations:(acceptance.limitations||[]).slice(0,8),
  }).slice(0,3500));
 }
 assert.equal(task.verification.passed,true,'production Compose acceptance requires a passing verifier verdict');
 assert.equal(acceptance.passed,true,'production Compose acceptance report must pass');
 assert.deepEqual(acceptance.failedStages||[],[],'production Compose must have no failed verifier stages');
 assert.deepEqual(acceptance.unverifiedChecks||[],[],'production Compose must have no unverified acceptance checks');
 assert.equal(verifierReport.stages.length,3,'all three independent verifier stages must be present');
 assert.ok(verifierReport.stages.every(stage=>stage.passed===true),'every persisted verifier stage must pass');
 assert.equal(interactionEvidence.passed,true,'interaction acceptance must pass');
 assert.equal(flowMatrix.coverage?.complete,true,'all manifest-derived source interactions and flows must be replayed');
 assert.equal(flowMatrix.coverage?.omittedFlows,0,'production interaction acceptance must not omit source flows');
 assert.equal(flowMatrix.coverage?.omittedReplayCases,0,'production interaction acceptance must not omit source replay cases');
 assert.ok(flowMatrix.total>0,'production worker must produce at least one flow-matrix case');
 assert.equal(flowMatrix.passed,flowMatrix.total,'every flow-matrix case must pass');
 assert.equal(flowMatrix.failed,0,'flow matrix must have no failed cases');
 assert.equal(flowMatrix.unverified,0,'flow matrix must have no unverified cases');
 assert.equal(flowMatrix.error,null,'flow matrix must execute without an error');
 assert.equal(acceptance.visualEvidence?.passed,true,'visual acceptance must pass');
 assert.ok(acceptance.visualEvidence.expected>0,'visual acceptance must expect measured viewports');
 assert.ok(acceptance.visualEvidence.expected>=9,'production acceptance must compare all three captured state pages across desktop, tablet, and mobile');
 assert.equal(acceptance.visualEvidence.expected,manifest.pages.length*manifest.configuration.viewportSpecs.length,'visual acceptance must cover every captured page at every configured viewport');
 assert.equal(acceptance.visualEvidence.measured,acceptance.visualEvidence.expected,'every expected viewport must be measured');
 assert.deepEqual(acceptance.visualEvidence.failures||[],[],'visual acceptance must have no failures');
 assert.deepEqual(acceptance.visualEvidence.limitations||[],[],'visual acceptance must have no limitations');
 assert.ok(fs.existsSync(comparisonPath)&&fs.statSync(comparisonPath).size>0,'worker must persist a non-empty comparison report');
 const verificationSummary={
  passed:task.verification.passed,
  failedStages:acceptance.failedStages||[],
  unverifiedChecks:acceptance.unverifiedChecks||[],
  stages:(verifierReport.stages||[]).map(stage=>({
   stage:stage.stage,
   passed:stage.passed,
   failedChecks:(stage.checks||[]).filter(check=>check?.ok===false).map(check=>check.name).slice(0,12),
   failedCheckDetails:(stage.checks||[]).filter(check=>check?.ok===false).map(check=>({name:check.name,detail:String(check.detail||'').slice(0,180)})).slice(0,12),
   unverifiedChecks:(stage.checks||[]).filter(check=>check?.ok===null||check?.skipped===true).map(check=>check.name).slice(0,12),
  })),
  comparisonReport:{exists:fs.existsSync(comparisonPath),bytes:fs.existsSync(comparisonPath)?fs.statSync(comparisonPath).size:0},
  interactionEvidence:{
   passed:interactionEvidence.passed,
   failures:interactionEvidence.failures||[],
   limitations:interactionEvidence.limitations||[],
   flowMatrix:{total:flowMatrix.total,passed:flowMatrix.passed,failed:flowMatrix.failed,unverified:flowMatrix.unverified,bugs:flowMatrix.bugs,note:flowMatrix.note,error:flowMatrix.error,coverage:flowMatrix.coverage},
  },
  visualEvidence:{passed:acceptance.visualEvidence?.passed,expected:acceptance.visualEvidence?.expected,measured:acceptance.visualEvidence?.measured,limitations:acceptance.visualEvidence?.limitations||[],failureCount:(acceptance.visualEvidence?.failures||[]).length},
 };
 console.log('production-compose-worker-verification-summary='+JSON.stringify(verificationSummary));
 const personalCreated=await fetch(base+'/api/tasks',{
  method:'POST',
  headers:{origin:base,'content-type':'application/json',authorization:'Bearer '+bearer},
  body:JSON.stringify({url:process.env.CLONER_TEST_FIXTURE_URL,pipeline:'v2',targetAuthorization:{authorized:true,scope:'full-site'}}),
 });
 const personalCreatedBody=await personalCreated.json().catch(()=>({}));
 if(personalCreated.status!==200||!personalCreatedBody.id)throw new Error('personal worker fixture submission failed: '+personalCreated.status+' '+JSON.stringify(personalCreatedBody));
 personalTaskId=personalCreatedBody.id;
 let personalTask=null;
 let sawPersonalArtifactsDir=false;
 const personalDeadline=Date.now()+150000;
 while(Date.now()<personalDeadline){
  const response=await fetch(base+'/api/tasks/'+encodeURIComponent(personalTaskId),{
   headers:{authorization:'Bearer '+bearer},
  });
  if(response.status!==200)throw new Error('personal task status returned '+response.status);
  personalTask=await response.json();
  if(personalTask.status==='exploring'&&personalTask.artifactsDir)sawPersonalArtifactsDir=true;
  if(terminal.has(personalTask.status))break;
  await new Promise(resolve=>setTimeout(resolve,500));
 }
 if(!personalTask||!terminal.has(personalTask.status)){
  throw new Error('personal Redis worker clone did not reach a terminal state within 150 seconds: '+JSON.stringify(exploration.getExplorationJob(personalTaskId)));
 }
 if(!['completed','completed_with_limitations'].includes(personalTask.status)){
  throw new Error('personal Redis worker clone reached an unsuccessful terminal state '+personalTask.status+': '+JSON.stringify(exploration.getExplorationJob(personalTaskId)).slice(0,5000));
 }
 assert.ok(sawPersonalArtifactsDir,'personal producer must publish its user-scoped artifact path while exploration runs');
 const personalArtifactsDir=path.resolve(personalTask.artifactsDir);
 assert.equal(path.dirname(personalArtifactsDir),path.join(process.cwd(),'artifacts','users',owner.id),'personal evidence must use its owner-scoped parent');
 const personalManifest=JSON.parse(fs.readFileSync(path.join(personalArtifactsDir,'manifest.json'),'utf8'));
 const personalJobId=path.basename(personalArtifactsDir);
 assert.equal(personalManifest.lifecycle?.jobId,personalJobId,'personal lifecycle marker must identify the generated artifact job');
 assert.equal(personalManifest.lifecycle?.userId,owner.id,'personal lifecycle marker must match the authenticated owner');
 assert.equal(personalManifest.lifecycle?.orgId??null,null,'personal lifecycle marker must not acquire an organization scope');
 assert.ok(Array.isArray(personalManifest.pages)&&personalManifest.pages.length>0,'personal worker must persist non-empty page evidence');
 const personalProjectDir=personalArtifactsDir+'-project';
 assert.match(fs.readFileSync(path.join(personalProjectDir,'index.html'),'utf8'),/Project A Worker Fixture/i,'personal project output must be generated');
 const personalArchive=path.join(personalArtifactsDir,'export.zip');
 const personalExportBytes=fs.statSync(personalArchive).size;
 assert.ok(personalExportBytes>0,'personal worker must finalize a non-empty export');
 const personalDbTask=await taskRepo.getV2TaskByJobId(personalJobId);
 assert.ok(personalDbTask,'personal task mirror must remain discoverable by generated job ID');
 assert.equal(personalDbTask.userId,owner.id,'personal task row must retain the authenticated owner');
 assert.equal(personalDbTask.orgId,null,'personal task row must not be assigned to the owner organization');
 const personalDelete=await fetch(base+'/api/tasks/'+encodeURIComponent(personalTaskId),{
  method:'DELETE',
  headers:{origin:base,authorization:'Bearer '+bearer},
 });
 if(personalDelete.status!==200)throw new Error('personal completed-task DELETE failed: '+personalDelete.status+' '+(await personalDelete.text()).slice(0,1000));
 let personalCleanup=null;
 const personalCleanupDeadline=Date.now()+30000;
 while(Date.now()<personalCleanupDeadline){
  personalCleanup=await taskRepo.getArtifactCleanupJob(personalDbTask.id);
  if(personalCleanup?.status==='completed')break;
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 assert.equal(personalCleanup?.status,'completed','personal deletion outbox must complete');
 assert.equal(personalCleanup.job_id,personalJobId,'personal cleanup must target only its generated job');
 assert.equal(personalCleanup.org_id,null,'personal cleanup must retain personal scope');
 const dbClient=await import('file:///app/src/database/client.js');
 const personalReceipt=await dbClient.query(
  'SELECT owner_user_id, org_id, artifact_count FROM task_deletion_records WHERE task_id=$1',
  [personalDbTask.id],
 );
 assert.equal(personalReceipt.rowCount,1,'personal deletion must leave one durable owner receipt');
 assert.equal(personalReceipt.rows[0].owner_user_id,owner.id,'personal deletion receipt must retain its owner');
 assert.equal(personalReceipt.rows[0].org_id,null,'personal deletion receipt must not cross into an organization');
 assert.equal(personalReceipt.rows[0].artifact_count,2,'personal deletion receipt must count evidence and project bundles');
 assert.ok(!fs.existsSync(personalArtifactsDir)&&!fs.existsSync(personalProjectDir),'personal DELETE must remove the paired evidence and project directories');
 console.log('production-compose-personal-worker-ok owner='+owner.id+' taskHandle='+personalTaskId+' jobId='+personalJobId+' userScopedPath=true databaseOwner=true exportBytes='+personalExportBytes+' pairedCleanup=true outbox='+personalCleanup.status+' artifactCount='+personalReceipt.rows[0].artifact_count);
 personalTaskId=null;
 const activeCreated=await fetch(base+'/api/tasks',{
  method:'POST',
  headers:{origin:base,'content-type':'application/json',authorization:'Bearer '+bearer,'x-org-id':orgId},
  body:JSON.stringify({url:process.env.CLONER_TEST_FIXTURE_URL,pipeline:'v2',targetAuthorization:{authorized:true,scope:'full-site'}}),
 });
 const activeCreatedBody=await activeCreated.json().catch(()=>({}));
 if(activeCreated.status!==200||!activeCreatedBody.id)throw new Error('active-delete worker fixture submission failed: '+activeCreated.status+' '+JSON.stringify(activeCreatedBody));
 activeTaskId=activeCreatedBody.id;
 let activeTask=null;
 let activeArtifactsDir=null;
 const activeStartDeadline=Date.now()+20000;
 while(Date.now()<activeStartDeadline){
  const response=await fetch(base+'/api/tasks/'+encodeURIComponent(activeTaskId),{
   headers:{authorization:'Bearer '+bearer,'x-org-id':orgId},
  });
  if(response.status!==200)throw new Error('active-delete task status returned '+response.status);
  activeTask=await response.json();
  if(activeTask.status==='exploring'&&activeTask.artifactsDir){
   activeArtifactsDir=path.resolve(activeTask.artifactsDir);
   break;
  }
  if(terminal.has(activeTask.status))throw new Error('active-delete fixture reached terminal state before its path was published: '+activeTask.status);
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 if(!activeArtifactsDir)throw new Error('org-scoped artifact path was not published while the second worker job was exploring');
 const activeDelete=await fetch(base+'/api/tasks/'+encodeURIComponent(activeTaskId),{
  method:'DELETE',
  headers:{origin:base,authorization:'Bearer '+bearer,'x-org-id':orgId},
 });
 const activeDeleteBody=await activeDelete.json().catch(()=>({}));
 if(activeDelete.status!==200||activeDeleteBody.cleanupPending!==true){
  throw new Error('active Redis/BullMQ DELETE did not defer cleanup: '+activeDelete.status+' '+JSON.stringify(activeDeleteBody));
 }
 const activeEntry=platformQueue.getEntry(activeTaskId);
 if(!activeEntry||activeEntry.status!=='cancelled'||!fs.existsSync(activeArtifactsDir)){
  throw new Error('active DELETE did not preserve its output while the BullMQ worker was running');
 }
 const activeProjectDir=activeArtifactsDir+'-project';
 const activeCleanupDeadline=Date.now()+150000;
 while(Date.now()<activeCleanupDeadline){
  if(activeEntry.executionFinished&&!fs.existsSync(activeArtifactsDir)&&!fs.existsSync(activeProjectDir))break;
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 if(!activeEntry.executionFinished||activeEntry.deleteCleanupError||fs.existsSync(activeArtifactsDir)||fs.existsSync(activeProjectDir)){
  throw new Error('deferred BullMQ paired cleanup failed: '+JSON.stringify({
   finished:activeEntry.executionFinished,
   cleanupError:activeEntry.deleteCleanupError||null,
   evidenceExists:fs.existsSync(activeArtifactsDir),
   projectExists:fs.existsSync(activeProjectDir),
  }));
 }
  let cleanupIntent=null;
  const outboxDeadline=Date.now()+30000;
  while(Date.now()<outboxDeadline){
   cleanupIntent=await taskRepo.getArtifactCleanupJob(activeEntry.dbTaskId);
   if(cleanupIntent?.status==='completed')break;
   await new Promise(resolve=>setTimeout(resolve,100));
  }
  if(cleanupIntent?.status!=='completed'||cleanupIntent.job_id!==activeEntry.jobId||cleanupIntent.org_id!==orgId){
   throw new Error('durable cleanup outbox did not complete with the expected org-scoped identity: '+JSON.stringify(cleanupIntent));
  }
  console.log('production-compose-active-delete-ok pending='+activeDeleteBody.cleanupPending+' finished='+activeEntry.executionFinished+' evidenceRemoved='+!fs.existsSync(activeArtifactsDir)+' projectRemoved='+!fs.existsSync(activeProjectDir)+' outbox='+cleanupIntent.status);
 console.log('production-compose-redis-worker-clone-ok status='+task.status+' verificationPassed='+task.verification.passed+' pages='+manifest.pages.length+' generatedFiles='+task.reconstruction.pages+' verificationStages='+task.verification.stages.length+' exportBytes='+fs.statSync(archive).size+' visualFailures='+JSON.stringify(visualFailures));
}catch(error){
 console.error('production Redis worker probe failed: '+String(error?.stack||error).slice(0,7000));
 process.exitCode=1;
}finally{
 if(taskId&&base){
  try{
   const deleted=await fetch(base+'/api/tasks/'+encodeURIComponent(taskId),{
    method:'DELETE',
    headers:{origin:base,authorization:'Bearer '+bearer,'x-org-id':orgId},
   });
   if(deleted.status!==200){console.error('production worker probe task cleanup returned '+deleted.status);process.exitCode=1}
  }catch(error){console.error('production worker probe task cleanup failed: '+String(error?.message||error));process.exitCode=1}
 }
 if(activeTaskId&&base){
  try{
   const deleted=await fetch(base+'/api/tasks/'+encodeURIComponent(activeTaskId),{
    method:'DELETE',
    headers:{origin:base,authorization:'Bearer '+bearer,'x-org-id':orgId},
   });
   if(deleted.status!==200){console.error('production active worker probe task cleanup returned '+deleted.status);process.exitCode=1}
  }catch(error){console.error('production active worker probe cleanup failed: '+String(error?.message||error));process.exitCode=1}
 }
 if(personalTaskId&&base){
  try{
   const deleted=await fetch(base+'/api/tasks/'+encodeURIComponent(personalTaskId),{
    method:'DELETE',
    headers:{origin:base,authorization:'Bearer '+bearer},
   });
   if(deleted.status!==200){console.error('production personal worker probe task cleanup returned '+deleted.status);process.exitCode=1}
  }catch(error){console.error('production personal worker probe task cleanup failed: '+String(error?.message||error));process.exitCode=1}
 }
 if(platform?.server){
  platform.server.closeAllConnections?.();
  if(platform.wss)await new Promise(resolve=>platform.wss.close(()=>resolve()));
  if(platform.server.listening)await new Promise(resolve=>platform.server.close(resolve));
 }
}
await new Promise(resolve=>process.stdout.write('',resolve));
process.exit(process.exitCode||0);`;

const API_RESTART_PROBE = String.raw`import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const base='http://127.0.0.1:4180';
const fixtureUrl=process.env.CLONER_TEST_RESTART_FIXTURE_URL;
const fixtureBase=process.env.CLONER_TEST_RESTART_FIXTURE_BASE_URL;
const markerPath=process.env.CLONER_TEST_RESTART_MARKER;
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
try{
 if(!fixtureUrl||!fixtureBase||!markerPath)throw new Error('API restart probe is missing its fixture URL, base URL, or marker path');
 const statsResponse=await fetch(fixtureBase+'/__stats');
 const stats=await statsResponse.json();
 if(statsResponse.status!==200||stats.held!==true)throw new Error('persistent worker fixture was not gated before restart probe');
 const auth=await import('file:///app/src/auth/auth-service.js');
 const tenants=await import('file:///app/src/database/tenant-repository.js');
 const database=await import('file:///app/src/database/client.js');
 const queueModule=await import('file:///app/src/queues/clone-queue.js');
 const email='compose-restart-'+crypto.randomBytes(8).toString('hex')+'@example.invalid';
 const secret='Restart-probe-secret-'+crypto.randomBytes(12).toString('hex')+'!';
 const owner=await auth.registerUser(email,secret);
 const bearer=(await auth.loginUser(email,secret)).token;
 const organization=await tenants.createOrganization({
  name:'Compose API restart fixture',
  slug:'compose-api-restart-'+crypto.randomBytes(8).toString('hex'),
  ownerUserId:owner.id,
 });
 const queue=queueModule.getCloneQueue();
 await queue.ready;
 assert.equal(queue.backend,'bullmq','API restart probe must use the live Redis/BullMQ queue');
 const created=await fetch(base+'/api/tasks',{
  method:'POST',
  headers:{origin:base,'content-type':'application/json',authorization:'Bearer '+bearer,'x-org-id':organization.id},
  body:JSON.stringify({url:fixtureUrl,pipeline:'v2',targetAuthorization:{authorized:true,scope:'full-site'}}),
 });
 const createdBody=await created.json().catch(()=>({}));
 if(created.status!==200||!createdBody.id)throw new Error('production API restart task submission failed: '+created.status+' '+JSON.stringify(createdBody));
 const taskHandle=createdBody.id;
 let jobId=null;
 let task=null;
 let artifactsDir=null;
 let fixturePending=0;
 const activeDeadline=Date.now()+30000;
 while(Date.now()<activeDeadline){
  const response=await fetch(base+'/api/tasks/'+encodeURIComponent(taskHandle),{
   headers:{authorization:'Bearer '+bearer,'x-org-id':organization.id},
  });
  if(response.status!==200)throw new Error('production API restart task status returned '+response.status);
  task=await response.json();
  if(task.status==='exploring'&&task.artifactsDir){
   artifactsDir=path.resolve(task.artifactsDir);
   jobId=task.id;
   if(!jobId)throw new Error('production API did not expose the active worker job ID');
    const fixtureStateResponse=await fetch(fixtureBase+'/__stats');
   const fixtureState=await fixtureStateResponse.json();
   fixturePending=fixtureState.pending||0;
   if(fixtureStateResponse.status===200&&await queue.getExecutionState(jobId)==='active'&&fixturePending>0)break;
   artifactsDir=null;
  }
  if(['completed','completed_with_limitations','error','cancelled'].includes(task.status)){
   throw new Error('restart fixture reached a terminal state before delete: '+task.status);
  }
  await wait(100);
 }
 if(!artifactsDir||fixturePending<1)throw new Error('production API worker never remained active on the held fixture response');
 const deleted=await fetch(base+'/api/tasks/'+encodeURIComponent(taskHandle),{
  method:'DELETE',
  headers:{origin:base,authorization:'Bearer '+bearer,'x-org-id':organization.id},
 });
 const deletedBody=await deleted.json().catch(()=>({}));
 if(deleted.status!==200||deletedBody.cleanupPending!==true){
  throw new Error('production API did not defer active worker deletion: '+deleted.status+' '+JSON.stringify(deletedBody));
 }
 if(await queue.getExecutionState(jobId)!=='active')throw new Error('fixture worker stopped before the API restart');
  const heldAfterDelete=await (await fetch(fixtureBase+'/__stats')).json();
 if(heldAfterDelete.pending<1)throw new Error('worker left the gated fixture request during DELETE');
 const projectDir=artifactsDir+'-project';
 if(!fs.existsSync(artifactsDir))throw new Error('active delete removed evidence before worker completion');
 let cleanup=null;
 let taskUuid=null;
 const outboxDeadline=Date.now()+15000;
 while(Date.now()<outboxDeadline){
  const found=await database.query(
   'SELECT task_id FROM task_artifact_cleanup_jobs WHERE job_id=$1',
   [jobId],
  );
  taskUuid=found.rows[0]?.task_id||null;
  if(taskUuid){
   cleanup=await (await import('file:///app/src/database/task-repository.js')).getArtifactCleanupJob(taskUuid);
   if(cleanup?.status==='pending')break;
  }
  await wait(100);
 }
 if(!taskUuid||!cleanup||cleanup.status!=='pending'){
  throw new Error('durable cleanup outbox was not pending after active DELETE: '+JSON.stringify(cleanup));
 }
 const marker={
  jobId,
  taskId:taskUuid,
  orgId:organization.id,
  artifactsDir,
  projectDir,
  attempts:cleanup.attempts,
  fixturePending:heldAfterDelete.pending,
 };
 const temporaryMarker=markerPath+'.tmp';
 fs.writeFileSync(temporaryMarker,JSON.stringify(marker),{flag:'w',mode:0o600});
 fs.renameSync(temporaryMarker,markerPath);
 console.log('production-compose-api-restart-active-delete-ready='+JSON.stringify({
  jobId,orgId:organization.id,cleanupPending:deletedBody.cleanupPending,worker:'active',outbox:cleanup.status,
 }));
 await database.closePool();
 setInterval(()=>{},60000);
}catch(error){
 if(markerPath){
  try{fs.writeFileSync(markerPath+'.error',JSON.stringify({message:String(error?.message||error),stack:String(error?.stack||'').slice(0,3000)}));}catch{}
 }
 console.error('production API restart probe failed: '+String(error?.stack||error).slice(0,5000));
 process.exit(1);
}`;

const API_RESTART_VERIFY = String.raw`import assert from 'node:assert/strict';
import fs from 'node:fs';

const markerPath=process.argv[2];
const mode=process.argv[3];
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const marker=JSON.parse(fs.readFileSync(markerPath,'utf8'));
const database=await import('file:///app/src/database/client.js');
const taskRepo=await import('file:///app/src/database/task-repository.js');
const queue=(await import('file:///app/src/queues/clone-queue.js')).getCloneQueue();
await queue.ready;
async function readState(){
 const [cleanup,state]=await Promise.all([
  taskRepo.getArtifactCleanupJob(marker.taskId),
  queue.getExecutionState(marker.jobId),
 ]);
 return {cleanup,state};
}
if(mode==='pre-release'){
 const deadline=Date.now()+60000;
 let current;
 while(Date.now()<deadline){
  current=await readState();
  if(current.cleanup?.attempts>marker.attempts&&current.cleanup.status==='pending'&&current.state==='active')break;
  if(current.cleanup?.status==='completed'||current.state==='finished'){
   throw new Error('API restart probe finished before the held worker fixture was released: '+JSON.stringify(current));
  }
  await wait(100);
 }
 assert.ok(current?.cleanup?.attempts>marker.attempts,'fresh API startup did not claim the durable cleanup outbox');
 assert.equal(current.cleanup.status,'pending','fresh API startup must defer cleanup while the worker is active');
 assert.equal(current.state,'active','separate worker must remain active across API restart');
 assert.ok(fs.existsSync(marker.artifactsDir),'fresh API startup removed evidence before worker completion');
 console.log('production-compose-api-restart-recovery-deferred-ok attempts='+current.cleanup.attempts+' worker='+current.state+' evidencePreserved='+fs.existsSync(marker.artifactsDir));
}else if(mode==='wait-complete'){
 const deadline=Date.now()+180000;
 let current;
 while(Date.now()<deadline){
  current=await readState();
  if(current.cleanup?.status==='completed')break;
  await wait(250);
 }
 assert.equal(current?.cleanup?.status,'completed','fresh API periodic recovery did not complete the durable cleanup outbox: '+JSON.stringify(current));
 assert.equal(current.cleanup.job_id,marker.jobId);
 assert.equal(current.cleanup.org_id,marker.orgId);
 assert.equal(current.state,'finished','worker execution must be terminal before artifact cleanup completes');
 assert.equal(fs.existsSync(marker.artifactsDir),false,'restart recovery left the org-scoped evidence output behind');
 assert.equal(fs.existsSync(marker.projectDir),false,'restart recovery left the generated project output behind');
 console.log('production-compose-api-restart-recovery-completed-ok attempts='+current.cleanup.attempts+' worker='+current.state+' evidenceRemoved=true projectRemoved=true outbox='+current.cleanup.status);
}else{
 throw new Error('unknown API restart verifier mode: '+mode);
}
await queue.close();
await database.closePool();`;

const PREVIEW_PROBE = String.raw`import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { requestPreviewRendererJson } from 'file:///app/src/platform/preview-renderer-client.js';
const base='http://127.0.0.1:4180';
const id='ct'+crypto.randomBytes(8).toString('hex');
const dir=path.join(process.cwd(),'platform-data',id);
const out=path.join(dir,'out');
fs.mkdirSync(out,{recursive:true});
fs.writeFileSync(path.join(dir,'task.json'),JSON.stringify({id,userId:'local',url:'https://fixture.invalid/',status:'done',createdAt:new Date().toISOString(),history:[]}));
const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/xXcAAAAASUVORK5CYII=','base64');
fs.writeFileSync(path.join(out,'pixel.png'),pixel);
fs.copyFileSync('/app/node_modules/playwright-core/lib/vite/traceViewer/codicon.DCmgc-ay.ttf',path.join(out,'local.ttf'));
fs.writeFileSync(path.join(out,'site.css'),'@font-face{font-family:"ComposeLocalFont";src:url("local.ttf") format("truetype")}body{background:rgb(240,230,210);color:rgb(10,20,30);font-family:"ComposeLocalFont"}button{position:absolute;left:30px;top:30px}');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitForInfo(sessionId,predicate,timeout=7000){
 const deadline=Date.now()+timeout;
 let info;
 while(Date.now()<deadline){
  info=await requestPreviewRendererJson('/sessions/'+sessionId+'/info');
  if(predicate(info))return info;
  await wait(75);
 }
 throw new Error('renderer info predicate timed out: '+JSON.stringify(info));
}
async function createSessionFor(taskId){
 const response=await fetch(base+'/api/tasks/'+taskId+'/preview-session',{method:'POST',headers:{origin:base}});
 const value=await response.json();
 if(response.status!==201||!value.sessionId)throw new Error('preview session create failed: '+response.status);
 return value.sessionId;
}
async function createSession(){return createSessionFor(id)}
async function deleteSession(sessionId){
 const response=await fetch(base+'/api/preview-sessions/'+sessionId,{method:'DELETE',headers:{origin:base}});
 if(response.status!==200)throw new Error('preview session delete failed: '+response.status);
}
async function verifyAuthenticatedTenantScope(){
 let auth,organizations,tasks,database,cloneQueue;
 const suffix=crypto.randomBytes(12).toString('hex');
 const owners=[];
 const sessions=[];
 let registry=null;
 let tenantProbePlatform=null;
 let tenantProbeBase=null;
 try{
  auth=await import('file:///app/src/auth/auth-service.js');
  organizations=await import('file:///app/src/platform/org-service.js');
  tasks=await import('file:///app/src/platform/tasks.js');
  database=await import('file:///app/src/database/client.js');
  cloneQueue=await import('file:///app/src/queues/clone-queue.js');
  const createOwner=async(label,color)=>{
   const credentials='T-'+crypto.randomBytes(18).toString('hex')+'!';
   const email='preview-scope-'+label+'-'+suffix+'@example.invalid';
   const user=await auth.registerUser(email,credentials);
   const owner={label,user,token:null,organization:null,organizations:[],task:null,sessionId:null};
   owners.push(owner);
   const login=await auth.loginUser(email,credentials);
   owner.token=login.token;
   owner.headers={authorization:'Bearer '+login.token,origin:base};
   const createdOrg=await organizations.createOrg({
    userId:user.id,
    name:'Preview scope '+label+' '+suffix,
    slug:'preview-scope-'+label+'-'+suffix,
   });
   owner.organization=createdOrg.org;
   owner.organizations.push(createdOrg.org);
   const task=tasks.createTask({url:'https://fixture.invalid/private-'+label,userId:user.id});
   owner.task=task;
   fs.writeFileSync(path.join(tasks.outDir(task.id),'index.html'),
    '<html><head><title>Scoped '+label+' preview</title></head><body style="margin:0;background:'+color+';font:32px sans-serif"><main style="padding:32px">'+label+' private owner content <button style="position:absolute;left:24px;top:100px;width:220px;height:90px" onclick="document.body.dataset.clicked=&quot;yes&quot;">'+label+' action</button></main></body></html>');
   return owner;
  };
  const expectStatus=async(response,status,label)=>{
   await response.arrayBuffer();
   if(response.status!==status)throw new Error(label+': expected '+status+', got '+response.status);
  };
  const createPreview=async(owner)=>{
   const response=await fetch(base+'/api/tasks/'+owner.task.id+'/preview-session',{method:'POST',headers:owner.headers});
   const value=await response.json();
   if(response.status!==201||!value.sessionId)throw new Error(owner.label+' authenticated owner preview failed: '+response.status);
   owner.sessionId=value.sessionId;
   sessions.push({owner,sessionId:value.sessionId,headers:owner.headers,apiBase:base});
  };
  const frame=async(owner,headers=owner.headers,sessionId=owner.sessionId,apiBase=base)=>{
   const response=await fetch(apiBase+'/api/preview-sessions/'+sessionId+'/frame',{headers});
   return {status:response.status,type:response.headers.get('content-type'),bytes:Buffer.from(await response.arrayBuffer())};
  };
  await createOwner('A','#f2c94c');
  await createOwner('B','#3698c4');
  await Promise.all(owners.map(createPreview));

  const [ownerA,ownerB]=owners;
  const [orgA,orgB]=[ownerA.organization.id,ownerB.organization.id];
  const priorQueueBackend=process.env.CLONER_QUEUE_BACKEND;
  process.env.CLONER_QUEUE_BACKEND='memory';
  try{
   const {startPlatform}=await import('file:///app/src/platform/server.js');
   tenantProbePlatform=await startPlatform({
    port:0,
    previewRendererSocketPath:process.env.CLONER_PREVIEW_RENDERER_SOCKET,
    previewContentRoot:process.env.CLONER_PREVIEW_CONTENT_ROOT||'/app/preview-content',
   });
   tenantProbeBase='http://127.0.0.1:'+tenantProbePlatform.port;
  }finally{
   if(priorQueueBackend===undefined)delete process.env.CLONER_QUEUE_BACKEND;
   else process.env.CLONER_QUEUE_BACKEND=priorQueueBackend;
  }
  const alternateOrg=(await organizations.createOrg({
   userId:ownerA.user.id,name:'Preview alternate scope '+suffix,slug:'preview-alt-'+suffix,
  })).org;
  ownerA.organizations.push(alternateOrg);
  registry=cloneQueue.getCloneQueue();
  const registerOrgOwnedTask=owner=>{
   const task=tasks.createTask({url:'https://fixture.invalid/org-'+owner.label,userId:owner.user.id});
   owner.orgTask=task;
   fs.writeFileSync(path.join(tasks.outDir(task.id),'index.html'),
    '<html><head><title>Organization '+owner.label+' preview</title></head><body style="margin:0;background:'+(owner===ownerA?'#f2c94c':'#3698c4')+';font:32px sans-serif"><main style="padding:32px">Organization '+owner.label+' content <button style="position:absolute;left:24px;top:100px;width:220px;height:90px" onclick="document.body.dataset.clicked=&quot;yes&quot;">Org action</button></main></body></html>');
   if(registry.getEntry(task.id))throw new Error('organization preview fixture job id collided');
   owner.orgEntry=registry.enqueue({
    payload:{url:task.url},jobId:task.id,
    owner:{userId:owner.user.id,orgId:owner.organization.id},
    run:async()=>{},
   });
   owner.orgEntry.artifactsDir=tasks.outDir(task.id);
  };
  registerOrgOwnedTask(ownerA);
  registerOrgOwnedTask(ownerB);
  const createOrgPreview=async owner=>{
   owner.orgHeaders={...owner.headers,origin:tenantProbeBase,'x-org-id':owner.organization.id};
   const response=await fetch(tenantProbeBase+'/api/tasks/'+owner.orgTask.id+'/preview-session',{
    method:'POST',headers:owner.orgHeaders,
   });
   const value=await response.json();
   if(response.status!==201||!value.sessionId)throw new Error(owner.label+' org-owned preview creation failed: '+response.status+' '+JSON.stringify(value));
   owner.orgSessionId=value.sessionId;
   sessions.push({owner,sessionId:value.sessionId,headers:owner.orgHeaders,apiBase:tenantProbeBase});
  };
  await Promise.all(owners.map(createOrgPreview));
  const [orgJobFrameA,orgJobFrameB]=await Promise.all([
   frame(ownerA,ownerA.orgHeaders,ownerA.orgSessionId,tenantProbeBase),
   frame(ownerB,ownerB.orgHeaders,ownerB.orgSessionId,tenantProbeBase),
  ]);
  for(const [owner,result] of [[ownerA,orgJobFrameA],[ownerB,orgJobFrameB]]){
   if(result.status!==200||result.type!=='image/jpeg'||result.bytes.length<1000){
    throw new Error(owner.label+' selected organization could not read its org-owned preview: '+result.status);
   }
  }
  const [orgPickA,orgPickB]=await Promise.all(owners.map(owner=>fetch(
   tenantProbeBase+'/api/preview-sessions/'+owner.orgSessionId+'/pick',
   {method:'POST',headers:{...owner.orgHeaders,'content-type':'application/json'},body:JSON.stringify({x:60,y:130})},
  )));
  await Promise.all([
   expectStatus(orgPickA,200,'owner A could not pick an element in its selected organization'),
   expectStatus(orgPickB,200,'owner B could not pick an element in its selected organization'),
  ]);

  for(const owner of owners){
   const ownScoped={...owner.headers,'x-org-id':owner.organization.id};
   await expectStatus(
    await fetch(base+'/api/tasks/'+owner.task.id+'/preview-session',{method:'POST',headers:ownScoped}),
    404,owner.label+' personal preview escaped its selected organization scope');
   await expectStatus(
    await fetch(base+'/api/preview-sessions/'+owner.sessionId+'/frame',{headers:ownScoped}),
    404,owner.label+' frame ignored its selected organization scope');
   await expectStatus(
    await fetch(base+'/api/preview-sessions/'+owner.sessionId+'/input',{
     method:'POST',headers:{...ownScoped,'content-type':'application/json'},
     body:JSON.stringify({type:'click',x:60,y:130}),
    }),
    404,owner.label+' input ignored its selected organization scope');
   await expectStatus(
    await fetch(base+'/api/preview-sessions/'+owner.sessionId+'/pick',{
     method:'POST',headers:{...ownScoped,'content-type':'application/json'},
     body:JSON.stringify({x:60,y:130}),
    }),
    404,owner.label+' element-pick ignored its selected organization scope');
   await expectStatus(
    await fetch(base+'/api/preview-sessions/'+owner.sessionId,{method:'DELETE',headers:ownScoped}),
    404,owner.label+' delete ignored its selected organization scope');
  }
  const alternateScope={...ownerA.orgHeaders,'x-org-id':alternateOrg.id};
  await expectStatus(
   await fetch(tenantProbeBase+'/api/tasks/'+ownerA.orgTask.id+'/preview-session',{method:'POST',headers:alternateScope}),
   404,'multi-org owner created an Org A preview while Org B was selected');
  await Promise.all([
   expectStatus(await fetch(tenantProbeBase+'/api/preview-sessions/'+ownerA.orgSessionId+'/frame',{headers:alternateScope}),404,'multi-org owner read an Org A frame while Org B was selected'),
   expectStatus(await fetch(tenantProbeBase+'/api/preview-sessions/'+ownerA.orgSessionId+'/input',{
    method:'POST',headers:{...alternateScope,'content-type':'application/json'},
    body:JSON.stringify({type:'click',x:60,y:130}),
   }),404,'multi-org owner sent input to Org A while Org B was selected'),
   expectStatus(await fetch(tenantProbeBase+'/api/preview-sessions/'+ownerA.orgSessionId+'/pick',{
    method:'POST',headers:{...alternateScope,'content-type':'application/json'},
    body:JSON.stringify({x:60,y:130}),
   }),404,'multi-org owner picked from Org A while Org B was selected'),
   expectStatus(await fetch(tenantProbeBase+'/api/preview-sessions/'+ownerA.orgSessionId,{method:'DELETE',headers:alternateScope}),404,'multi-org owner deleted Org A while Org B was selected'),
  ]);
  const foreignOrgCreate=await fetch(base+'/api/tasks/'+ownerA.task.id+'/preview-session',{
   method:'POST',headers:{...ownerA.headers,'x-org-id':orgB},
  });
  await expectStatus(foreignOrgCreate,403,'non-member organization selector did not fail closed');
  const foreignOrgFrame=await fetch(base+'/api/preview-sessions/'+ownerA.sessionId+'/frame',{
   headers:{...ownerA.headers,'x-org-id':orgB},
  });
  await expectStatus(foreignOrgFrame,403,'non-member organization frame selector did not fail closed');

  const [
   crossFrameA,crossFrameB,crossInputA,crossInputB,crossPickA,crossPickB,crossDeleteA,crossDeleteB,
   orgCrossFrameA,orgCrossFrameB,orgCrossInputA,orgCrossInputB,orgCrossPickA,orgCrossPickB,orgCrossDeleteA,orgCrossDeleteB,
  ]=await Promise.all([
   fetch(base+'/api/preview-sessions/'+ownerB.sessionId+'/frame',{headers:ownerA.headers}),
   fetch(base+'/api/preview-sessions/'+ownerA.sessionId+'/frame',{headers:ownerB.headers}),
   fetch(base+'/api/preview-sessions/'+ownerB.sessionId+'/input',{method:'POST',headers:{...ownerA.headers,'content-type':'application/json'},body:JSON.stringify({type:'click',x:50,y:130})}),
   fetch(base+'/api/preview-sessions/'+ownerA.sessionId+'/input',{method:'POST',headers:{...ownerB.headers,'content-type':'application/json'},body:JSON.stringify({type:'click',x:50,y:130})}),
   fetch(base+'/api/preview-sessions/'+ownerB.sessionId+'/pick',{method:'POST',headers:{...ownerA.headers,'content-type':'application/json'},body:JSON.stringify({x:50,y:130})}),
   fetch(base+'/api/preview-sessions/'+ownerA.sessionId+'/pick',{method:'POST',headers:{...ownerB.headers,'content-type':'application/json'},body:JSON.stringify({x:50,y:130})}),
   fetch(base+'/api/preview-sessions/'+ownerB.sessionId,{method:'DELETE',headers:ownerA.headers}),
   fetch(base+'/api/preview-sessions/'+ownerA.sessionId,{method:'DELETE',headers:ownerB.headers}),
   fetch(tenantProbeBase+'/api/preview-sessions/'+ownerB.orgSessionId+'/frame',{headers:ownerA.orgHeaders}),
   fetch(tenantProbeBase+'/api/preview-sessions/'+ownerA.orgSessionId+'/frame',{headers:ownerB.orgHeaders}),
   fetch(tenantProbeBase+'/api/preview-sessions/'+ownerB.orgSessionId+'/input',{method:'POST',headers:{...ownerA.orgHeaders,'content-type':'application/json'},body:JSON.stringify({type:'click',x:50,y:130})}),
   fetch(tenantProbeBase+'/api/preview-sessions/'+ownerA.orgSessionId+'/input',{method:'POST',headers:{...ownerB.orgHeaders,'content-type':'application/json'},body:JSON.stringify({type:'click',x:50,y:130})}),
   fetch(tenantProbeBase+'/api/preview-sessions/'+ownerB.orgSessionId+'/pick',{method:'POST',headers:{...ownerA.orgHeaders,'content-type':'application/json'},body:JSON.stringify({x:50,y:130})}),
   fetch(tenantProbeBase+'/api/preview-sessions/'+ownerA.orgSessionId+'/pick',{method:'POST',headers:{...ownerB.orgHeaders,'content-type':'application/json'},body:JSON.stringify({x:50,y:130})}),
   fetch(tenantProbeBase+'/api/preview-sessions/'+ownerB.orgSessionId,{method:'DELETE',headers:ownerA.orgHeaders}),
   fetch(tenantProbeBase+'/api/preview-sessions/'+ownerA.orgSessionId,{method:'DELETE',headers:ownerB.orgHeaders}),
  ]);
  await Promise.all([
   expectStatus(crossFrameA,404,'owner A read owner B frame'),
   expectStatus(crossFrameB,404,'owner B read owner A frame'),
   expectStatus(crossInputA,404,'owner A sent input to owner B session'),
   expectStatus(crossInputB,404,'owner B sent input to owner A session'),
   expectStatus(crossPickA,404,'owner A picked from owner B session'),
   expectStatus(crossPickB,404,'owner B picked from owner A session'),
   expectStatus(crossDeleteA,404,'owner A deleted owner B session'),
   expectStatus(crossDeleteB,404,'owner B deleted owner A session'),
   expectStatus(orgCrossFrameA,404,'owner A read owner B org frame under Org A scope'),
   expectStatus(orgCrossFrameB,404,'owner B read owner A org frame under Org B scope'),
   expectStatus(orgCrossInputA,404,'owner A sent input to owner B org session'),
   expectStatus(orgCrossInputB,404,'owner B sent input to owner A org session'),
   expectStatus(orgCrossPickA,404,'owner A picked from owner B org session'),
   expectStatus(orgCrossPickB,404,'owner B picked from owner A org session'),
   expectStatus(orgCrossDeleteA,404,'owner A deleted owner B org session'),
   expectStatus(orgCrossDeleteB,404,'owner B deleted owner A org session'),
  ]);

  const readBurst=async(owner)=>{
   const responses=await Promise.all(Array.from({length:5},()=>frame(owner,owner.orgHeaders,owner.orgSessionId,tenantProbeBase)));
   const accepted=responses.filter(value=>value.status===200&&value.type==='image/jpeg'&&value.bytes.length>1000);
   const rejected=responses.filter(value=>value.status===429);
   if(!accepted.length||accepted.length+rejected.length!==responses.length){
    throw new Error(owner.label+' simultaneous frame burst returned unexpected statuses: '+responses.map(value=>value.status).join(','));
   }
   return accepted[0];
  };
  await wait(300);
  const [burstA,burstB]=await Promise.all([readBurst(ownerA),readBurst(ownerB)]);
  if(burstA.bytes.equals(burstB.bytes))throw new Error('separate tenant sessions returned identical preview frames');
  const [inputA,inputB]=await Promise.all(owners.map(owner=>fetch(
   tenantProbeBase+'/api/preview-sessions/'+owner.orgSessionId+'/input',
   {method:'POST',headers:{...owner.orgHeaders,'content-type':'application/json'},body:JSON.stringify({type:'click',x:60,y:130})},
  )));
  await Promise.all([
   expectStatus(inputA,200,'owner A simultaneous authorized input'),
   expectStatus(inputB,200,'owner B simultaneous authorized input'),
  ]);
  await wait(300);
  const [afterA,afterB]=await Promise.all([
   frame(ownerA,ownerA.orgHeaders,ownerA.orgSessionId,tenantProbeBase),
   frame(ownerB,ownerB.orgHeaders,ownerB.orgSessionId,tenantProbeBase),
  ]);
  for(const [owner,result] of [[ownerA,afterA],[ownerB,afterB]]){
   if(result.status!==200||result.type!=='image/jpeg'||result.bytes.length<1000){
    throw new Error(owner.label+' owner frame failed after concurrent input: '+result.status);
   }
  }
  if(afterA.bytes.equals(afterB.bytes))throw new Error('tenant-isolated previews collapsed to identical frames after input');
  const [deleteOrgA,deleteOrgB]=await Promise.all(owners.map(owner=>fetch(
   tenantProbeBase+'/api/preview-sessions/'+owner.orgSessionId,
   {method:'DELETE',headers:owner.orgHeaders},
  )));
  await Promise.all([
   expectStatus(deleteOrgA,200,'owner A could not delete its selected-organization session'),
   expectStatus(deleteOrgB,200,'owner B could not delete its selected-organization session'),
  ]);
  const legacyViewer=await fetch(tenantProbeBase+'/preview/'+ownerA.task.id,{
   headers:{...ownerA.orgHeaders,'x-org-id':orgA},redirect:'manual',
  });
  await expectStatus(legacyViewer,404,'legacy viewer ignored the selected organization scope');
  console.log('production-compose-authenticated-preview-tenant-scope-ok');
  console.log('production-compose-authenticated-concurrent-tenant-isolation-ok');
  console.log('production-compose-authenticated-org-preview-isolation-ok');
 }finally{
  for(const session of [...sessions].reverse()){
   await fetch(session.apiBase+'/api/preview-sessions/'+session.sessionId,{method:'DELETE',headers:session.headers}).catch(()=>{});
  }
  tenantProbePlatform?.server?.closeAllConnections?.();
  if(tenantProbePlatform?.wss)await new Promise(resolve=>tenantProbePlatform.wss.close(()=>resolve()));
  if(tenantProbePlatform?.server?.listening)await new Promise(resolve=>tenantProbePlatform.server.close(resolve));
  for(const owner of [...owners].reverse()){
   if(owner.task)tasks?.deleteTask(owner.task.id);
   if(owner.orgTask){
    tasks?.deleteTask(owner.orgTask.id);
    registry?.entries.delete(owner.orgTask.id);
    if(owner.orgEntry?.tempId){
     registry?.entries.delete(owner.orgEntry.tempId);
     registry?.aliases.delete(owner.orgEntry.tempId);
    }
   }
   for(const organization of [...(owner.organizations||[])].reverse()){
    if(database)await database.query('DELETE FROM organizations WHERE id=$1',[organization.id]).catch(()=>{});
   }
   if(owner.user&&database)await database.query('DELETE FROM users WHERE id=$1',[owner.user.id]).catch(()=>{});
  }
  await database?.closePool().catch(()=>{});
 }
}
async function verifyRedisWorkerClone(){
 const workerProbeTimeoutMs=480_000;
 const fixturePath=process.env.CLONER_TEST_FIXTURE_PATH;
 if(!fixturePath||!/^\/worker-fixture-[a-f0-9]+$/.test(fixturePath))throw new Error('isolated fixture path is invalid');
 const fixtureUrl=process.env.CLONER_TEST_FIXTURE_URL;
 const fixtureBase=process.env.CLONER_TEST_FIXTURE_BASE_URL;
 if(!fixtureBase||fixtureUrl!==fixtureBase+fixturePath)throw new Error('worker fixture URL does not match the IP-pinned isolated fixture service');
 const getFixtureStats=async()=>{
  const response=await fetch(fixtureBase+'/__stats');
  if(response.status!==200)throw new Error('worker fixture stats returned '+response.status);
  return response.json();
 };
 const unallowlistedTarget=fixtureUrl.replace(fixturePath,'/not-allowlisted');
  const privateTarget=await fetch(base+'/api/tasks',{
   method:'POST',headers:{origin:base,'content-type':'application/json'},
    body:JSON.stringify({url:unallowlistedTarget,pipeline:'v2',targetAuthorization:{authorized:true,scope:'full-site'}}),
  });
  const privateBody=await privateTarget.json().catch(()=>({}));
  if(privateTarget.status!==400||!String(privateBody.error||'').includes('private')){
    throw new Error('test API did not reject a private target outside the exact fixture URL allowlist: '+privateTarget.status+' '+JSON.stringify(privateBody));
  }
  const requestsBeforeWorker=(await getFixtureStats()).requestCount;
  const worker=spawn(process.execPath,['/tmp/worker-compose-probe.mjs'],{
    env:{...process.env,CLONER_TEST_FIXTURE_URL:fixtureUrl,CLONER_TEST_FIXTURE_PATH:fixturePath,CLONER_TEST_FIXTURE_BASE_URL:fixtureBase},
   stdio:['ignore','pipe','pipe'],
  });
  let stdout='',stderr='',timedOut=false;
  worker.stdout.on('data',chunk=>{stdout=(stdout+chunk.toString()).slice(-16000)});
  worker.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-16000)});
  const outcome=await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{timedOut=true;worker.kill('SIGKILL')},workerProbeTimeoutMs);
   worker.once('error',error=>{clearTimeout(timer);reject(error)});
   worker.once('close',(code,signal)=>{clearTimeout(timer);resolve({code,signal})});
  });
  if(outcome.code!==0){
   const timeoutLabel=timedOut?' ('+(workerProbeTimeoutMs/1000)+'s timeout)':'';
   throw new Error('Redis-backed production worker clone failed'+timeoutLabel+': '+(stderr||stdout||outcome.signal||outcome.code).slice(-4000));
  }
  const requestsAfterWorker=(await getFixtureStats()).requestCount;
  if(requestsAfterWorker<=requestsBeforeWorker)throw new Error('worker completed without requesting the isolated fixture');
  if(!stdout.includes('production-compose-redis-worker-clone-ok')){
   throw new Error('worker subprocess exited without its verified clone result: '+(stdout||stderr).slice(-4000));
  }
  console.log(stdout.trim());
   console.log('production-compose-unallowlisted-private-target-rejected-ok');
}
let sessionId=null;
let resourceSessionId=null;
let recoverySessionId=null;
let resourceTaskId=null;
let recoveryTaskId=null;
try{
 const headers={origin:base};
 fs.writeFileSync(path.join(out,'index.html'),'<html><head><title>waiting</title><link rel="stylesheet" href="site.css"></head><body><h1 id="state">before</h1><img id="local" src="pixel.png"><img id="external" src="https://example.com/blocked.png"><button onclick="document.getElementById(&quot;state&quot;).textContent=&quot;after&quot;">change</button><script>window.policy=[];document.addEventListener("securitypolicyviolation",event=>window.policy.push(event.violatedDirective+":"+event.blockedURI));document.title="local-assets-pending";(async()=>{let face=null,fontError="",fontUrl=new URL("local.ttf",location.href).href;try{face=await new FontFace("ComposeLocalProbe",\'url("\'+fontUrl+\'")\').load();document.fonts.add(face)}catch(error){fontError=String(error.message||error).slice(0,100)}const deadline=Date.now()+1500;const local=document.querySelector("#local");const external=document.querySelector("#external");const hasCss=()=>Array.from(document.styleSheets).some(sheet=>sheet.href?.endsWith("/site.css"));while(Date.now()<deadline&&(!local.complete||!external.complete||!hasCss()))await new Promise(resolve=>setTimeout(resolve,50));const css=hasCss();const color=getComputedStyle(document.body).color;const timing=performance.getEntriesByType("resource").find(entry=>entry.name===fontUrl);const ready=local.naturalWidth===1&&css&&color==="rgb(10, 20, 30)"&&face?.status==="loaded"&&external.complete&&external.naturalWidth===0;document.title=ready?"local-assets-ready":"local-assets-failed:image="+local.naturalWidth+";css="+css+";color="+color+";font="+(face?.status||fontError||"missing")+";http="+(timing?.responseStatus||0)+";bytes="+(timing?.transferSize||0)+";external="+external.naturalWidth+";policy="+window.policy.join(",")})();setTimeout(()=>location.assign("https://example.com/script-navigation"),5000)</script></body></html>');
 sessionId=await createSession();
 const copiedFont=path.join('/app/preview-content',sessionId,'local.ttf');
 if(!fs.existsSync(copiedFont)||fs.statSync(copiedFont).size<1000)throw new Error('preview copy omitted the local font asset');
 console.log('production-compose-font-copy-ok');
 const assets=await waitForInfo(sessionId,info=>info.title==='local-assets-ready'||info.title.startsWith('local-assets-failed'));
 if(assets.title!=='local-assets-ready')throw new Error('production renderer did not serve captured image/CSS/font or block external image: '+assets.title);
 console.log('production-compose-local-image-css-font-and-external-asset-policy-ok');
 const readFrame=async()=>{const r=await fetch(base+'/api/preview-sessions/'+sessionId+'/frame');return {status:r.status,type:r.headers.get('content-type'),bytes:Buffer.from(await r.arrayBuffer())}};
 const first=await readFrame();
 if(first.status!==200||first.type!=='image/jpeg'||first.bytes.length<1000)throw new Error('API did not relay a JPEG from the Compose renderer');
 const input=await fetch(base+'/api/preview-sessions/'+sessionId+'/input',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({type:'click',x:50,y:45})});
 if(input.status!==200)throw new Error('preview input failed: '+input.status);
 await new Promise(resolve=>setTimeout(resolve,260));
 const second=await readFrame();
 if(second.status!==200||first.bytes.equals(second.bytes))throw new Error('renderer frame did not change after click');
 await waitForInfo(sessionId,info=>info.title==='Navigation blocked',12000);
 console.log('production-compose-script-navigation-blocked-ok');
 await deleteSession(sessionId);
 sessionId=null;

 fs.writeFileSync(path.join(out,'index.html'),'<html><head><title>link navigation fixture</title></head><body><a href="https://example.com/link-navigation" style="position:absolute;left:30px;top:30px">external link</a></body></html>');
 sessionId=await createSession();
 const linkClick=await fetch(base+'/api/preview-sessions/'+sessionId+'/input',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({type:'click',x:50,y:45})});
 if(linkClick.status!==200)throw new Error('external link click failed: '+linkClick.status);
 await waitForInfo(sessionId,info=>info.title==='Navigation blocked');
 console.log('production-compose-link-navigation-blocked-ok');
 await deleteSession(sessionId);
 sessionId=null;

 fs.writeFileSync(path.join(out,'index.html'),'<html><head><title>meta navigation fixture</title><meta http-equiv="refresh" content="1;url=https://example.com/meta-navigation"></head><body>navigation test</body></html>');
 sessionId=await createSession();
 await waitForInfo(sessionId,info=>info.title==='Navigation blocked');
 console.log('production-compose-meta-navigation-blocked-ok');
 await deleteSession(sessionId);
 sessionId=null;
 await verifyAuthenticatedTenantScope();

 resourceTaskId='ct'+crypto.randomBytes(8).toString('hex');
 const resourceDir=path.join(process.cwd(),'platform-data',resourceTaskId);
 const resourceOut=path.join(resourceDir,'out');
 fs.mkdirSync(resourceOut,{recursive:true});
 fs.writeFileSync(path.join(resourceDir,'task.json'),JSON.stringify({id:resourceTaskId,userId:'local',url:'https://fixture.invalid/resource-stress',status:'done',createdAt:new Date().toISOString(),history:[]}));
 fs.writeFileSync(path.join(resourceOut,'index.html'),'<html><head><title>resource-stress-start</title></head><body><script>setTimeout(()=>{const start=performance.now();while(performance.now()-start<2500){};window.resourceHold=new ArrayBuffer(128*1024*1024);new Uint8Array(window.resourceHold).fill(90);document.title="resource-stress-complete"},600)</script></body></html>');
 resourceSessionId=await createSessionFor(resourceTaskId);
 await new Promise(resolve=>setTimeout(resolve,850));
 recoveryTaskId='ct'+crypto.randomBytes(8).toString('hex');
 const recoveryDir=path.join(process.cwd(),'platform-data',recoveryTaskId);
 const recoveryOut=path.join(recoveryDir,'out');
 fs.mkdirSync(recoveryOut,{recursive:true});
 fs.writeFileSync(path.join(recoveryDir,'task.json'),JSON.stringify({id:recoveryTaskId,userId:'local',url:'https://fixture.invalid/resource-recovery',status:'done',createdAt:new Date().toISOString(),history:[]}));
 fs.writeFileSync(path.join(recoveryOut,'index.html'),'<html><head><title>resource-recovery-ready</title></head><body>recovery session</body></html>');
 recoverySessionId=await createSessionFor(recoveryTaskId);
 const stressed=await waitForInfo(resourceSessionId,info=>info.title==='resource-stress-complete',10000);
 if(stressed.title!=='resource-stress-complete')throw new Error('hostile preview did not complete bounded CPU/memory probe');
 const healthyFrame=await fetch(base+'/api/preview-sessions/'+recoverySessionId+'/frame');
 const healthyBytes=Buffer.from(await healthyFrame.arrayBuffer());
 if(healthyFrame.status!==200||healthyBytes.length<1000)throw new Error('renderer did not recover a healthy session after hostile preview load');
 await deleteSession(resourceSessionId);
 resourceSessionId=null;
 await deleteSession(recoverySessionId);
 recoverySessionId=null;
 console.log('production-compose-hostile-preview-bounded-load-recovery-ok');
 await verifyRedisWorkerClone();
 console.log('production-compose-preview-create-assets-jpeg-click-navigation-delete-ok');
}finally{
 if(sessionId)await fetch(base+'/api/preview-sessions/'+sessionId,{method:'DELETE',headers:{origin:base}}).catch(()=>{});
 if(resourceSessionId)await fetch(base+'/api/preview-sessions/'+resourceSessionId,{method:'DELETE',headers:{origin:base}}).catch(()=>{});
 if(recoverySessionId)await fetch(base+'/api/preview-sessions/'+recoverySessionId,{method:'DELETE',headers:{origin:base}}).catch(()=>{});
 if(resourceTaskId)await fetch(base+'/api/tasks/'+resourceTaskId,{method:'DELETE',headers:{origin:base}}).catch(()=>{});
 if(recoveryTaskId)await fetch(base+'/api/tasks/'+recoveryTaskId,{method:'DELETE',headers:{origin:base}}).catch(()=>{});
 await fetch(base+'/api/tasks/'+id,{method:'DELETE',headers:{origin:base}}).catch(()=>{});
}
await new Promise(resolve=>process.stdout.write('',resolve));
process.exit(0);`;

function verifyInternalComposeNetwork() {
  const networks = run("docker", [
    "network", "ls", "-q", "--filter", `label=com.docker.compose.project=${PROJECT}`,
  ], { timeout: 30_000 });
  requireSuccess(networks, "listing isolated Compose network");
  const ids = networks.stdout.trim().split(/\s+/).filter(Boolean);
  assert.equal(ids.length, 1, "expected exactly one isolated Compose network");

  const inspected = run("docker", ["network", "inspect", ids[0]], { timeout: 30_000 });
  requireSuccess(inspected, "inspecting isolated Compose network");
  const network = JSON.parse(inspected.stdout)[0];
  assert.equal(network.Internal, true, "test network must deny external routing");
  const workerId = run("docker", [...composeArgs(), "ps", "-q", "worker"], { timeout: 30_000 });
  requireSuccess(workerId, "locating isolated Compose worker");
  const workerInspect = run("docker", ["inspect", workerId.stdout.trim()], { timeout: 30_000 });
  requireSuccess(workerInspect, "inspecting isolated Compose worker environment");
  const workerEnv = JSON.parse(workerInspect.stdout)[0].Config.Env || [];
  assert.ok(workerEnv.includes(`CLONER_PRIVATE_TARGET_URL_ALLOWLIST=${WORKER_FIXTURE_URL}`), "worker must receive only the exact fixture URL exception");
  assert.ok(!workerEnv.includes("CLONER_ALLOW_PRIVATE_TARGETS=1"), "worker must not receive the global private-target bypass");
  const apiId = run("docker", [...composeArgs(), "ps", "-q", "api"], { timeout: 30_000 });
  requireSuccess(apiId, "locating isolated Compose API");
  const apiInspect = run("docker", ["inspect", apiId.stdout.trim()], { timeout: 30_000 });
  requireSuccess(apiInspect, "inspecting isolated Compose API environment");
  const apiContainer = JSON.parse(apiInspect.stdout)[0];
  const apiEnv = apiContainer.Config.Env || [];
  assert.ok(!apiEnv.includes("CLONER_ALLOW_PRIVATE_TARGETS=1"), "production API must retain its strict private-target policy");
  assert.ok(apiEnv.includes(`CLONER_PRIVATE_TARGET_URL_ALLOWLIST=${WORKER_FIXTURE_URL}`), "isolated API must receive only the exact fixture URL exception");
  const bindings = apiContainer.HostConfig.PortBindings;
  assert.deepEqual(Object.keys(bindings ?? {}), ["4180/tcp"]);
  assert.equal(bindings["4180/tcp"].length, 1);
  assert.equal(bindings["4180/tcp"][0].HostIp, "127.0.0.1", "running API must keep the production loopback bind");
  console.log("PASS running production API publishes HTTP only on host loopback");
  const fixtureId = run("docker", [...composeArgs(), "ps", "-q", "worker-fixture"], { timeout: 30_000 });
  requireSuccess(fixtureId, "locating the isolated worker fixture");
  const fixtureInspect = run("docker", ["inspect", fixtureId.stdout.trim()], { timeout: 30_000 });
  requireSuccess(fixtureInspect, "inspecting the isolated fixture address");
  const fixtureContainer = JSON.parse(fixtureInspect.stdout)[0];
  const fixtureAddress = fixtureContainer.NetworkSettings.Networks[network.Name]?.IPAddress;
  assert.equal(fixtureAddress, WORKER_FIXTURE_IP, "the allowlisted address must equal the fixture's live container address");
  assert.equal(fixtureAddress, new URL(WORKER_FIXTURE_URL).hostname, "the fixture URL must pin the browser to that address");
  console.log("PASS isolated production Compose runtime network has Docker Internal=true");
}

async function verifyApplicationPath() {
  fs.writeFileSync(PROBE_FILE, PREVIEW_PROBE, { encoding: "utf8", flag: "wx" });
  fs.writeFileSync(WORKER_PROBE_FILE, WORKER_PROBE, { encoding: "utf8", flag: "wx" });
  fs.writeFileSync(API_RESTART_PROBE_FILE, API_RESTART_PROBE, { encoding: "utf8", flag: "wx" });
  fs.writeFileSync(API_RESTART_VERIFY_FILE, API_RESTART_VERIFY, { encoding: "utf8", flag: "wx" });
  const apiId = run("docker", [...composeArgs(), "ps", "-q", "api"], { timeout: 30_000 });
  requireSuccess(apiId, "locating production API container");
  const containerId = apiId.stdout.trim();
  assert.ok(containerId, "production API container is missing");

  requireSuccess(
    run("docker", ["cp", PROBE_FILE, `${containerId}:/tmp/preview-compose-probe.mjs`], { timeout: 30_000 }),
    "staging isolated preview probe",
  );
  requireSuccess(
    run("docker", ["cp", WORKER_PROBE_FILE, `${containerId}:/tmp/worker-compose-probe.mjs`], { timeout: 30_000 }),
    "staging isolated Redis worker probe",
  );
  requireSuccess(
    run("docker", ["cp", API_RESTART_PROBE_FILE, `${containerId}:/tmp/api-restart-probe.mjs`], { timeout: 30_000 }),
    "staging production API restart probe",
  );
  requireSuccess(
    run("docker", ["cp", API_RESTART_VERIFY_FILE, `${containerId}:/tmp/api-restart-verify.mjs`], { timeout: 30_000 }),
    "staging production API restart verifier",
  );
  const preview = run(
    "docker",
    [...composeArgs(), "exec", "-T", "-e", `CLONER_TEST_FIXTURE_URL=${WORKER_FIXTURE_URL}`, "-e", `CLONER_TEST_FIXTURE_BASE_URL=${WORKER_FIXTURE_BASE_URL}`, "-e", `CLONER_TEST_FIXTURE_PATH=${WORKER_FIXTURE_PATH}`, "api", "node", "/tmp/preview-compose-probe.mjs"],
    { timeout: 600_000 },
  );
  requireSuccess(preview, "production Compose preview session");
  assert.match(preview.stdout, /production-compose-local-image-css-font-and-external-asset-policy-ok/);
  assert.match(preview.stdout, /production-compose-script-navigation-blocked-ok/);
  assert.match(preview.stdout, /production-compose-link-navigation-blocked-ok/);
  assert.match(preview.stdout, /production-compose-meta-navigation-blocked-ok/);
  assert.match(preview.stdout, /production-compose-authenticated-preview-tenant-scope-ok/);
  assert.match(preview.stdout, /production-compose-authenticated-concurrent-tenant-isolation-ok/);
  assert.match(preview.stdout, /production-compose-authenticated-org-preview-isolation-ok/);
  assert.match(preview.stdout, /production-compose-hostile-preview-bounded-load-recovery-ok/);
  assert.match(preview.stdout, /production-compose-redis-worker-clone-ok/);
  assert.match(preview.stdout, /production-compose-unallowlisted-private-target-rejected-ok/);
  assert.match(preview.stdout, /production-compose-preview-create-assets-jpeg-click-navigation-delete-ok/);
  const workerEvidence = preview.stdout.split(/\r?\n/)
    .find((line) => line.includes("production-compose-redis-worker-clone-ok"));
  assert.ok(workerEvidence, "production worker did not emit its terminal clone evidence");
  console.log(`PASS production Redis worker pipeline and export — ${workerEvidence.trim()}`);
  const responsiveEvidence = preview.stdout.split(/\r?\n/)
    .find((line) => line.includes("production-compose-worker-responsive-evidence="));
  assert.ok(responsiveEvidence, "production worker did not emit its responsive reconstruction evidence");
  console.log(responsiveEvidence.trim());
  const verificationSummary = preview.stdout.split(/\r?\n/)
    .find((line) => line.includes("production-compose-worker-verification-summary="));
  assert.ok(verificationSummary, "production worker did not emit its verifier acceptance summary");
  console.log(verificationSummary.trim());
  assert.match(preview.stdout, /production-compose-personal-worker-ok/);
  const personalEvidence = preview.stdout.split(/\r?\n/)
    .find((line) => line.includes("production-compose-personal-worker-ok"));
  assert.ok(personalEvidence, "production worker did not emit its personal artifact ownership and cleanup evidence");
  console.log(personalEvidence.trim());
  assert.match(preview.stdout, /production-compose-active-delete-ok/);
  const activeDeleteEvidence = preview.stdout.split(/\r?\n/)
    .find((line) => line.includes("production-compose-active-delete-ok"));
  assert.ok(activeDeleteEvidence, "production worker did not emit its active-delete cleanup evidence");
  console.log(`PASS production Redis/BullMQ active-delete cleanup — ${activeDeleteEvidence.trim()}`);
  console.log("PASS production API rejects the isolated private clone target");
  console.log("PASS production renderer preserves captured assets, click behavior, and blocks external asset/script/link/meta navigation through read-only IPC");

  const readiness = run("docker", [
    ...composeArgs(), "exec", "-T", "api", "node", "--input-type=module", "-e",
    "const root=await fetch('http://127.0.0.1:4180/');const html=await root.text();const ready=await fetch('http://127.0.0.1:4180/readyz');if(root.status!==200||!html.includes('Cloner')||ready.status!==200)process.exit(1);console.log('api-ui-ready-ok')",
  ], { timeout: 30_000 });
  requireSuccess(readiness, "production API UI/readiness request");
  assert.match(readiness.stdout, /api-ui-ready-ok/);
  console.log("PASS production API serves the UI and reports ready");
}

async function verifyApiRestartRecovery() {
  const hold = run("docker", [
    ...composeArgs(), "exec", "-T", "worker-fixture", "node", "--input-type=module", "-e",
    "const r=await fetch('http://127.0.0.1:41981/__hold');const b=await r.json();if(r.status!==200||b.held!==true)process.exit(1);console.log('fixture-held')",
  ], { timeout: 15_000 });
  requireSuccess(hold, "holding the persistent worker fixture");
  assert.match(hold.stdout, /fixture-held/);

  const apiId = run("docker", [...composeArgs(), "ps", "-q", "api"], { timeout: 30_000 });
  const workerId = run("docker", [...composeArgs(), "ps", "-q", "worker"], { timeout: 30_000 });
  const fixtureId = run("docker", [...composeArgs(), "ps", "-q", "worker-fixture"], { timeout: 30_000 });
  requireSuccess(apiId, "locating API before restart recovery test");
  requireSuccess(workerId, "locating worker before restart recovery test");
  requireSuccess(fixtureId, "locating fixture before restart recovery test");
  const apiContainerId = apiId.stdout.trim();
  const workerContainerId = workerId.stdout.trim();
  const fixtureContainerId = fixtureId.stdout.trim();
  assert.ok(apiContainerId && workerContainerId && fixtureContainerId);

  const launch = run("docker", [
    ...composeArgs(), "exec", "-d", "-T",
    "-e", `CLONER_TEST_RESTART_FIXTURE_URL=${WORKER_FIXTURE_URL}`,
    "-e", `CLONER_TEST_RESTART_FIXTURE_BASE_URL=${WORKER_FIXTURE_BASE_URL}`,
    "-e", `CLONER_TEST_RESTART_MARKER=${RESTART_MARKER_PATH}`,
    "api", "node", "/tmp/api-restart-probe.mjs",
  ], { timeout: 30_000 });
  requireSuccess(launch, "launching the active-delete API restart probe");

  const readProbeResult = () => {
    const marker = JSON.stringify(RESTART_MARKER_PATH);
    const script = `import fs from 'node:fs';const p=${marker};if(fs.existsSync(p+'.error'))process.stdout.write(JSON.stringify({error:fs.readFileSync(p+'.error','utf8')}));else if(fs.existsSync(p))process.stdout.write(JSON.stringify({marker:fs.readFileSync(p,'utf8')}));else process.stdout.write('{}');`;
    const result = run("docker", [
      ...composeArgs(), "exec", "-T", "api", "node", "--input-type=module", "-e", script,
    ], { timeout: 15_000 });
    requireSuccess(result, "reading API restart probe state");
    return JSON.parse(result.stdout.trim() || "{}");
  };

  const probeDeadline = Date.now() + 60_000;
  let probeResult = {};
  while (Date.now() < probeDeadline) {
    probeResult = readProbeResult();
    if (probeResult.error) throw new Error(`active-delete API restart probe failed: ${probeResult.error}`);
    if (probeResult.marker) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(probeResult.marker, "API restart probe did not publish its durable active-delete marker");
  const marker = JSON.parse(probeResult.marker);
  assert.ok(marker.jobId && marker.taskId && marker.orgId && marker.artifactsDir && marker.projectDir);
  assert.ok(Number.isInteger(marker.attempts));
  assert.ok(marker.fixturePending >= 1, "restart probe marker must include a worker held on the persistent fixture");

  assertOwnedProjectResources(projectResources());
  const restart = run("docker", ["restart", "--time", "0", apiContainerId], { timeout: 90_000 });
  requireSuccess(restart, "crash-restarting the isolated production API container");
  const readyDeadline = Date.now() + 90_000;
  let readiness = null;
  while (Date.now() < readyDeadline) {
    readiness = run("docker", [
      ...composeArgs(), "exec", "-T", "api", "node", "--input-type=module", "-e",
      "const r=await fetch('http://127.0.0.1:4180/readyz').catch(()=>null);if(!r||r.status!==200)process.exit(1);console.log('restarted-api-ready')",
    ], { timeout: 5_000 });
    if (readiness.status === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  requireSuccess(readiness, "waiting for the restarted production API readiness endpoint");
  assert.match(readiness.stdout, /restarted-api-ready/);

  const makeRetryDue = run("docker", [
    ...composeArgs(), "exec", "-T", "postgres",
    "psql", "-U", "cloner", "-d", "cloner", "-Atqc",
    `UPDATE task_artifact_cleanup_jobs SET next_attempt_at=now() WHERE task_id='${marker.taskId}'::uuid AND status='pending' RETURNING task_id`,
  ], { timeout: 15_000 });
  requireSuccess(makeRetryDue, "making the isolated cleanup retry immediately eligible");

  const restartedApiId = run("docker", [...composeArgs(), "ps", "-q", "api"], { timeout: 30_000 });
  const runningWorkerId = run("docker", [...composeArgs(), "ps", "-q", "worker"], { timeout: 30_000 });
  const runningFixtureId = run("docker", [...composeArgs(), "ps", "-q", "worker-fixture"], { timeout: 30_000 });
  requireSuccess(restartedApiId, "locating API after restart");
  requireSuccess(runningWorkerId, "locating worker after API restart");
  requireSuccess(runningFixtureId, "locating fixture after API restart");
  assert.equal(restartedApiId.stdout.trim(), apiContainerId, "API restart must reuse the isolated service container");
  assert.equal(runningWorkerId.stdout.trim(), workerContainerId, "API restart must leave the separate worker container running");
  assert.equal(runningFixtureId.stdout.trim(), fixtureContainerId, "API restart must leave the persistent fixture available");
  const workerInspect = run("docker", ["inspect", workerContainerId], { timeout: 15_000 });
  requireSuccess(workerInspect, "checking worker after the API crash restart");
  assert.equal(JSON.parse(workerInspect.stdout)[0].State.Status, "running");

  const fixtureState = run("docker", [
    ...composeArgs(), "exec", "-T", "worker-fixture", "node", "--input-type=module", "-e",
    "const r=await fetch('http://127.0.0.1:41981/__stats');const b=await r.json();process.stdout.write(JSON.stringify(b))",
  ], { timeout: 15_000 });
  requireSuccess(fixtureState, "checking held fixture state after API restart");
  const heldState = JSON.parse(fixtureState.stdout.trim());
  assert.equal(heldState.held, true);
  assert.ok(heldState.pending >= 1, "worker must still be waiting on the persistent fixture after API restart");

  const deferred = run("docker", [
    ...composeArgs(), "exec", "-T", "api", "node", "/tmp/api-restart-verify.mjs", RESTART_MARKER_PATH, "pre-release",
  ], { timeout: 75_000 });
  requireSuccess(deferred, "verifying API startup defers cleanup while the worker is active");
  assert.match(deferred.stdout, /production-compose-api-restart-recovery-deferred-ok/);
  console.log(deferred.stdout.trim());

  const release = run("docker", [
    ...composeArgs(), "exec", "-T", "worker-fixture", "node", "--input-type=module", "-e",
    "const r=await fetch('http://127.0.0.1:41981/__release');const b=await r.json();if(r.status!==200||b.pending!==0||b.releasedCount<1)process.exit(1);console.log(JSON.stringify(b))",
  ], { timeout: 15_000 });
  requireSuccess(release, "releasing the persistent worker fixture");

  const completed = run("docker", [
    ...composeArgs(), "exec", "-T", "api", "node", "/tmp/api-restart-verify.mjs", RESTART_MARKER_PATH, "wait-complete",
  ], { timeout: 200_000 });
  requireSuccess(completed, "waiting for fresh API process to recover deferred artifact cleanup");
  assert.match(completed.stdout, /production-compose-api-restart-recovery-completed-ok/);
  console.log(completed.stdout.trim());
}

function verifyRendererNetworkBoundary() {
  const result = run("docker", [
    ...composeArgs(), "exec", "-T", "preview-renderer", "node", "--input-type=module", "-e",
    "import fs from 'node:fs';import os from 'node:os';const nonLoopback=Object.values(os.networkInterfaces()).flat().filter(value=>value&&!value.internal);let egress=false;try{const response=await fetch('http://1.1.1.1/',{signal:AbortSignal.timeout(2000)});egress=response.ok}catch{}let cpus,memory,pids;if(fs.existsSync('/sys/fs/cgroup/cpu.max')){const [quota,period]=fs.readFileSync('/sys/fs/cgroup/cpu.max','utf8').trim().split(/\\s+/).map(Number);cpus=quota/period;memory=Number(fs.readFileSync('/sys/fs/cgroup/memory.max','utf8').trim());pids=Number(fs.readFileSync('/sys/fs/cgroup/pids.max','utf8').trim())}else{const quota=Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us','utf8'));const period=Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us','utf8'));cpus=quota/period;memory=Number(fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes','utf8'));pids=Number(fs.readFileSync('/sys/fs/cgroup/pids/pids.max','utf8'))}if(nonLoopback.length||egress||Math.abs(cpus-2)>0.01||memory!==3*1024**3||pids!==512){console.error(JSON.stringify({nonLoopback,egress,cpus,memory,pids}));process.exit(1)}console.log('renderer-network-none-and-live-cgroup-limits-ok '+JSON.stringify({cpus,memory,pids}))",
  ], { timeout: 15_000 });
  requireSuccess(result, "checking production renderer egress and cgroup resource boundaries");
  assert.match(result.stdout, /renderer-network-none-and-live-cgroup-limits-ok/);
  console.log(`PASS running production renderer network and cgroup boundaries — ${result.stdout.trim()}`);
}

function verifyDatabaseMigrations() {
  const expected = fs.readdirSync(path.join(ROOT, "src", "database", "migrations"))
    .filter((name) => name.endsWith(".sql")).length;
  const actual = run("docker", [
    ...composeArgs(), "exec", "-T", "postgres",
    "psql", "-U", "cloner", "-d", "cloner", "-Atqc",
    "SELECT count(*) FROM _migrations",
  ], { timeout: 30_000 });
  requireSuccess(actual, "reading production migration history");
  assert.equal(Number(actual.stdout.trim()), expected, "production migrator did not apply every migration");
  console.log(`PASS production database records all ${expected} migrations`);
}

function cleanup() {
  if (composeUpInvoked) {
    const resources = projectResources();
    assertOwnedProjectResources(resources);
    const down = run("docker", [...composeArgs(), "down", "-v", "--remove-orphans"], { timeout: 120_000 });
    requireSuccess(down, "isolated Compose cleanup");
    const leftovers = projectResources();
    assert.equal(leftovers.containers.length, 0, "test project containers remain after cleanup");
    assert.equal(leftovers.volumes.length, 0, "test project volumes remain after cleanup");
  }

  const resolvedTemp = path.resolve(TEMP_ROOT);
  assert.equal(path.dirname(resolvedTemp), TEMP_PARENT);
  assert.ok(path.basename(resolvedTemp).startsWith("cloner-compose-verify-"));
  fs.rmSync(resolvedTemp, { recursive: true, force: true });
}

async function main() {
  assertLoopbackSafeDockerEngine();
  writeIsolatedComposeFiles();
  const before = projectResources();
  assert.equal(before.containers.length, 0, "random test project already has containers");
  assert.equal(before.volumes.length, 0, "random test project already has volumes");
  validateComposeTopology();

  console.log("Starting fresh production Compose services; the build can take a few minutes…");
  composeUpInvoked = true;
  const up = run("docker", [...composeArgs(), "up", "-d", "--build"], { timeout: 900_000 });
  requireSuccess(up, "production Compose startup");
  const rows = await waitForServices();
  console.log(`PASS production services ready (${rows.length} services; migrator exited successfully)`);
  verifyDatabaseMigrations();
  verifyRendererNetworkBoundary();
  verifyInternalComposeNetwork();
  await verifyApplicationPath();
  await verifyApiRestartRecovery();
}

try {
  await main();
} catch (error) {
  console.error(`FAIL production Compose test — ${String(error?.stack || error).slice(0, 1800)}`);
  process.exitCode = 1;
} finally {
  try {
    cleanup();
    console.log("PASS removed only this run's Compose containers, volumes, and temporary files");
  } catch (error) {
    console.error(`FAIL isolated Compose cleanup — ${String(error?.stack || error).slice(0, 1200)}`);
    process.exitCode = 1;
  }
}
