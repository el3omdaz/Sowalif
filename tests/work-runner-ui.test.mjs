import test from 'node:test';
import assert from 'node:assert/strict';
import { initWorkRunner } from '../js/work-runner.js?v=59';
class Node {
  constructor() { this.children=[]; this.events={}; this.value=''; this.checked=false; this.textContent=''; }
  append(...nodes){this.children.push(...nodes);} replaceChildren(...nodes){this.children=nodes;}
  addEventListener(name,fn){this.events[name]=fn;} async fire(name){return this.events[name]?.({target:this});}
}
test('work settings stay with their project and task controls follow existing jobs without launching another', async () => {
  const nodes=new Map(); const node=id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);};
  const chat={id:'a',title:'First'}; let saved,followed,stopped; const calls=[];
  const ui=initWorkRunner({document:{querySelector:s=>node(s.slice(1)),createElement:()=>new Node()},getChat:()=>chat,getChats:()=>[chat],getProjectId:c=>'profile-'+c.id,isLocal:()=>true,
    getExecution:()=>({runtime:'docker',timeoutMinutes:0,maxTurns:100,memoryMb:3072,cpus:2,browserTools:true,teamMode:false}),saveExecution:(_chat,options)=>(saved=options,true),
    loadStatus:async()=>({executionVersion:1,dockerReady:false,nativeRuntime:{available:true},maxConcurrent:2}),
    api:async(path,data)=>{calls.push({path,data});return{tasks:[{id:'saved-run',projectId:'profile-a',engine:'codex',state:'running',runtime:'windows'}]};},
    onFollow:(task,project)=>{followed={task,project};},onStop:task=>{stopped=task;},
  });
  await ui.refresh();
  assert.deepEqual(calls[0],{path:'tasks',data:{projectIds:['profile-a']}});
  node('workRuntime').value='windows'; await node('workRuntime').fire('change');
  assert.equal(saved.runtime,'windows'); assert.equal(saved.timeoutMinutes,0);
  const buttons=node('workTaskList').children[0].children.filter(n=>n.events.click);
  await buttons[0].fire('click'); assert.equal(followed.task.id,'saved-run'); assert.equal(followed.project,chat);
  await buttons[1].fire('click'); assert.equal(stopped.id,'saved-run');
  assert.ok(calls.every(call=>call.path==='tasks'));
});

test('invalid execution values do not replace the saved project settings', async () => {
  const nodes=new Map();const node=id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);};let writes=0;
  const ui=initWorkRunner({document:{querySelector:s=>node(s.slice(1)),createElement:()=>new Node()},getChat:()=>({id:'a'}),getChats:()=>[],getProjectId:c=>c.id,isLocal:()=>true,
    getExecution:()=>({runtime:'docker',timeoutMinutes:0,maxTurns:100,memoryMb:3072,cpus:2,browserTools:true,teamMode:false}),saveExecution:()=>{writes++;return true;},loadStatus:async()=>({}),api:async()=>({}),onFollow(){},onStop(){}});
  ui.renderPreferences();node('workCpus').value='999';await node('workCpus').fire('change');assert.equal(writes,0);assert.match(node('workRunnerStatus').textContent,/تعذّر حفظ/);
});
