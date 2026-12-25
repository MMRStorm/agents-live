// Rows follow codex-rs/protocol/src/protocol.rs. All data is invented.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'al-')); process.env.CODEX_HOME=path.join(root,'codex'); process.env.AGENTS_LIVE_HOME=path.join(root,'live');
const c=await import('../scripts/codex.mjs'), q=await import('../scripts/quota.mjs');
assert.deepEqual(await c.listCodexSessions(),[]);
assert.equal((await c.readCodexQuota()).status,'missing');
const day=path.join(process.env.CODEX_HOME,'sessions','2026','12','25');
fs.mkdirSync(day,{recursive:true});
const id=n=>`0199aaaa-bbbb-7ccc-8ddd-00000000000${n}`;
const f=n=>path.join(day,`rollout-2026-12-25T10-00-00-${id(n)}.jsonl`);
let t=Date.now()-60000;
const row=(type,payload)=>JSON.stringify({timestamp:new Date(t+=1000).toISOString(),type,payload})+'\n';
const now=Math.floor(Date.now()/1000);
const msg=(role,text)=>row('response_item',{type:'message',role,content:[{type:role==='user'?'input_text':'output_text',text}]});
fs.writeFileSync(f(1), row('session_meta',{id:id(1),cwd:'C:\\dev\\demo',originator:'codex_cli_rs',cli_version:'1',source:'cli'})
 +row('event_msg',{type:'task_started',turn_id:'a',model_context_window:272000})+row('turn_context',{cwd:'C:\\dev\\demo',model:'gpt-5.5-codex'})
 +msg('user','<environment_context>\n<cwd>x</cwd></environment_context>')+msg('developer','secret rules')
 +msg('user','# Context from my IDE setup:\n## Active file: a.js\n\n## My request for Codex:\nCorrige le panier')+row('event_msg',{type:'user_message',message:'Corrige le panier'})
 +row('response_item',{type:'function_call',name:'update_plan',arguments:JSON.stringify({plan:[{step:'Lire',status:'completed'},{step:'Corriger',status:'in_progress'}]}),call_id:'p'})
 +row('response_item',{type:'function_call_output',call_id:'p',output:'Plan updated'})
 +row('response_item',{type:'function_call',name:'shell',arguments:JSON.stringify({command:['bash','-lc','npm test']}),call_id:'s'})
 +row('response_item',{type:'function_call_output',call_id:'s',output:'{"output":"boom","metadata":{"exit_code":1}}'})
 +row('response_item',{type:'custom_tool_call',name:'apply_patch',input:'*** Begin Patch\n*** Update File: src/cart.js\n@@',call_id:'c'})
 +msg('assistant','Je corrige.')
 +'{"type":"event_msg", broken\n'
 +row('event_msg',{type:'token_count',info:{total_token_usage:{input_tokens:9000,cached_input_tokens:0,output_tokens:700,reasoning_output_tokens:0,total_tokens:9700},last_token_usage:{input_tokens:5000,output_tokens:100,total_tokens:5100},model_context_window:272000},rate_limits:{limit_id:'codex',limit_name:null,primary:{used_percent:30,window_minutes:300,resets_at:now+3600},secondary:{used_percent:80.5,window_minutes:10080,resets_at:now-5},credits:null,plan_type:'plus'}}));
fs.writeFileSync(f(2), row('session_meta',{id:id(2),cwd:'/x',parent_thread_id:id(1),agent_nickname:'Ada',agent_role:'explorer',source:{subagent:{thread_spawn:{parent_thread_id:id(1),depth:1}}}})+row('session_meta',{id:id(1),cwd:'/parent'})+row('event_msg',{type:'task_started',turn_id:'b'})+msg('user','Explore'));
let l=await c.listCodexSessions();
assert.equal(l.length,1);
const s=l[0];
assert.equal(s.title,'Corrige le panier');
assert.equal(s.status,'working');
assert.equal(s.project,'demo');
assert.equal(s.model,'gpt-5.5-codex');
assert.equal(s.contextTokens,5100);
assert.equal(s.outputTokens,700);
assert.equal(s.subagentsRunning,1);
let d=await c.readCodexSession(id(1));
assert.deepEqual(d.events.map(e=>[e.kind,e.detail,e.status]),[['user','Corrige le panier',null],['tool','','ok'],['tool','npm test','error'],['tool','cart.js','running'],['text','Je corrige.',null]]);
assert.equal(d.plan[1].status,'in_progress');
assert.equal(d.subagents[0].title,'Ada');
assert.equal(d.subagents[0].type,'explorer');
assert(!JSON.stringify(d).includes('secret rules'));
let k=await c.readCodexQuota();
assert.equal(k.groups[0].buckets[0].remaining,0.7);
assert.equal(k.groups[0].buckets[0].window,'5h');
assert.deepEqual(k.groups[0].buckets[1],{window:'weekly',remaining:null,resetsAt:null});
fs.appendFileSync(path.join(process.env.CODEX_HOME,'session_index.jsonl'),JSON.stringify({id:id(1),thread_name:'Panier',updated_at:'x'})+'\n');
fs.appendFileSync(f(1),row('event_msg',{type:'task_complete',turn_id:'a'}));
l=await c.listCodexSessions();
assert.equal(l[0].status,'idle');
assert.equal(l[0].title,'Panier');
d=await c.readCodexSession(id(1));
assert.equal(d.events[3].status,null);
await assert.rejects(c.readCodexSession('../x'),{statusCode:400});
await assert.rejects(c.readCodexSession(id(9)),{statusCode:404});
const old=new Date(Date.now()-2*3600e3);
fs.utimesSync(f(1),old,old);
assert.equal((await c.listCodexSessions())[0].status,'closed');
// Claude quota
const Q=fileURLToPath(new URL('../scripts/claude-quota.mjs',import.meta.url));
assert.equal((await q.readClaudeQuota()).status,'missing');
const sl=u=>execFileSync(process.execPath,[Q],{input:JSON.stringify({model:{display_name:'Opus'},rate_limits:{five_hour:{used_percentage:u,resets_at:now+3000},seven_day:{used_percentage:20,resets_at:now+90000}}}),encoding:'utf8'});
assert.match(sl(40),/reste 5 h 60 %/);
sl(35);
let r=await q.readClaudeQuota();
assert.equal(r.groups[0].buckets[0].remaining,0.6);
assert.equal(spawnSync(process.execPath,[Q],{input:'{"model":{"display_name":"Opus"}}'}).status,0);
assert.equal((await q.readClaudeQuota()).groups[0].buckets.length,2);
assert.equal(spawnSync(process.execPath,[Q,'--five-hour','abc']).status,1);
assert.equal(spawnSync(process.execPath,[Q],{input:'zz'}).status,1);
fs.rmSync(root,{recursive:true});
