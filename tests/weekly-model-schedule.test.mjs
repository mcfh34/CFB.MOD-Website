import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";

const fixture={
 season:2026,week:9,sourceStamp:"fixture-revision",formulaRevision:"fixture-formula",
 profiles:[
  {id:"A",team:"A",season:2026,week:9,offense:[1,1,1,1,1],defense:[1,1,1,1,1]},
  {id:"B",team:"B",season:2026,week:9,offense:[1,1,1,1,1],defense:[1,1,1,1,1]},
 ],
 games:[
  {gameId:"1",homeTeam:"A",awayTeam:"B",completed:true,homePoints:10,awayPoints:0,homeWin:.01},
  {gameId:"2",homeTeam:"A",awayTeam:"B",completed:false,homePoints:null,awayPoints:null,homeWin:1},
 ],
};
const runner=new URL("../scripts/weekly-model-job.ts",import.meta.url);
const workflow=readFileSync(new URL("../.github/workflows/weekly-model.yml",import.meta.url),"utf8");

test("schedule uses one Central-time trigger and preserves production branch and concurrency",()=>{
 const schedules=workflow.match(/^    - cron:.*$/gm);
 assert.deepEqual(schedules,["    - cron: '30 12 * * 0'"]);
 assert.match(workflow,/timezone: 'America\/Chicago'/);
 assert.match(workflow,/branches: \[main\]/);
 assert.match(workflow,/group: harper-weekly-model/);
 assert.match(workflow,/cancel-in-progress: false/);
 // Noon stays 12:30 Central both in standard and daylight time.
 const clock=new Intl.DateTimeFormat("en-US",{timeZone:"America/Chicago",hourCycle:"h23",hour:"2-digit",minute:"2-digit"});
 assert.equal(clock.format(new Date("2026-12-27T18:30:00Z")),"12:30");
 assert.equal(clock.format(new Date("2026-07-12T17:30:00Z")),"12:30");
});

test("delayed scheduled job computes and publishes through mock endpoints, deduplicates, and preserves local calculation",()=>{
 const dir=mkdtempSync(join(tmpdir(),"harper-weekly-test-"));
 try{
  const input=join(dir,"input.json"),preload=join(dir,"mock.mjs"),published=join(dir,"published.json");
  writeFileSync(input,JSON.stringify(fixture));
  writeFileSync(preload,`
import {readFileSync,writeFileSync} from "node:fs";
const RealDate=Date;
globalThis.Date=class extends RealDate { constructor(...a){super(...(a.length?a:[process.env.FIXTURE_NOW]))} static now(){return new RealDate(process.env.FIXTURE_NOW).getTime()} };
const fixture=JSON.parse(readFileSync(process.env.FIXTURE_INPUT,"utf8"));
globalThis.fetch=async(url,init={})=>{
 const u=new URL(String(url)),method=init.method||"GET";
 if(process.env.FIXTURE_MODE==="local")throw Error("Local mode attempted a network request");
 if(u.hostname!=="fixture.invalid")throw Error("Unexpected external destination: "+u.hostname);
 if(u.pathname==="/api/background/input"&&method==="GET")return Response.json(fixture);
 if(u.pathname==="/api/background/result"&&method==="GET")return Response.json(process.env.FIXTURE_MODE==="matched"?{sourceStamp:fixture.sourceStamp,formulaRevision:fixture.formulaRevision}:{sourceStamp:"old-source",formulaRevision:fixture.formulaRevision});
 if(u.pathname==="/identity"&&method==="GET")return Response.json({value:"fixture-token"});
 if(u.pathname==="/api/background/result"&&method==="POST"){
  if(init.headers.authorization!=="Bearer fixture-token")throw Error("Missing mock token");
  writeFileSync(process.env.FIXTURE_PUBLISHED,init.body);
  return Response.json({status:"published fixture"});
 }
 throw Error("Unexpected fixture request: "+method+" "+u.pathname);
};`);
  const run=(mode,args=[],now="2026-12-27T22:33:00Z")=>{
   const r=spawnSync(process.execPath,["--import","tsx","--import",preload,runner.pathname,...args],{
    encoding:"utf8",env:{...process.env,GITHUB_EVENT_NAME:"schedule",HARPER_SITE_URL:"https://fixture.invalid",
     ACTIONS_ID_TOKEN_REQUEST_URL:"https://fixture.invalid/identity?request=mock",ACTIONS_ID_TOKEN_REQUEST_TOKEN:"mock",
     FIXTURE_MODE:mode,FIXTURE_INPUT:input,FIXTURE_PUBLISHED:published,FIXTURE_NOW:now}
   });
   assert.equal(r.status,0,r.stderr||r.stdout);return r.stdout;
  };
  assert.match(run("local",["--input",input]),/Computed 2 teams, 50000 simulations/);
  const expected=JSON.parse(readFileSync(input+".result.json","utf8"));
  assert.equal(expected.iterations,50000);
  assert.equal(expected.winDistributions[0].expectedWins,2);
  assert.equal(expected.winDistributions[1].expectedWins,0);
  // December 27 logs ran at 4:33 PM Central, outside the former noon-only gate.
  assert.match(run("stale"),/published fixture/);
  assert.deepEqual(JSON.parse(readFileSync(published,"utf8")),expected);
  rmSync(published);
  assert.match(run("matched"),/already matches this source revision/);
  assert.throws(()=>readFileSync(published),{code:"ENOENT"});
  // A delayed summer start must also run.
  assert.match(run("stale",[],"2026-07-12T23:15:00Z"),/published fixture/);
  const summer=JSON.parse(readFileSync(published,"utf8"));
  delete summer.generatedAt;delete expected.generatedAt;
  assert.deepEqual(summer,expected);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
