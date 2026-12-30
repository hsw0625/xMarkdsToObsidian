import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { buildTimeline,renderRunLogs } from '../src/run-logs.mjs';

const at = seconds=>new Date(Date.UTC(2026,11,30,4,0,seconds)).toISOString();
const job={id:'42',title:'Original',translatedTitle:'中文标题',source:'x',model:'Local',done:true,createdAt:at(10),completedAt:at(20),failures:[]};
const clip={...job,id:'1234567890abcdef1234',source:'clip',title:'Web title',translatedTitle:'剪藏译文',createdAt:at(30),completedAt:at(45)};
const scan=t=>({time:at(t),completed:26,known:101,pending:0,jobErrors:[]});
const eventData={
  jobs:[{...job,failures:[{phase:'translation',time:at(12),model:'Primary',error:'LLM_INVALID_JSON',batch:3,ms:1600}]},clip],
  archives:[{id:'42',notePath:'/private/vault/Original.md',completedAt:at(10),failures:[{time:at(3),error:'X_POST_NOT_FOUND'}]}],
  sync:[scan(60),scan(55),scan(33),{...scan(31),error:'AUTH_EXPIRED'},scan(28)],
  figures:[{id:clip.id,title:'Web title',model:'Local',time:at(44),details:[{recognized:4,sent:3,validated:3,drawn:3}]}],
};

test('timeline interleaves sources by time, retaining fallback errors, successes and independent figure results',()=>{
  const rows=buildTimeline(eventData);
  assert.deepEqual(rows.map(e=>e.time),[60,45,44,33,31,30,28,20,12,10,3].map(at));
  assert.equal(rows[0].details.length,1);
  assert.equal(rows[1].source,'clip');
  assert.equal(rows[2].type,'figure');
  assert.equal(rows[2].source,'clip');
  assert.match(rows[1].info,/入队至完成 15 秒/);
  assert.match(rows[7].info,/切换模型后完成/);
  assert.match(rows[7].details.join(' '),/Primary.*第 3 批/);
  assert.deepEqual(rows.filter(e=>e.status==='error').map(e=>e.type),['sync','translate','archive']);
  assert.doesNotMatch(JSON.stringify(rows),/private\/vault/);
});

test('clipper deduplication, active jobs and missing legacy times do not invent success events',()=>{
  const rows=buildTimeline({jobs:[{...clip,processingMs:2310,failures:[{model:'Test',error:'LLM_HTTP_429'}]},
    {...job,done:false,activeAt:at(60),completedAt:null,summaryOnly:true}],
    archives:[{id:clip.id,source:'clip',completedAt:at(29),title:'Web title'}]});
  assert.equal(rows.filter(e=>e.type==='archive').length,1);
  assert.equal(rows[0].type,'summary');
  assert.equal(rows[0].status,'pending');
  assert.match(rows[1].info,/本轮耗时 2 秒/);
  assert.equal(rows.at(-1).time,undefined);
  assert.equal(rows.at(-1).status,'error');
});

test('auto refresh retains active filters, open details and last good page on failure',async t=>{
  let tick,interval,fail=false,calls=0;
  const render=data=>renderRunLogs(data,'test-nonce');
  const page=new JSDOM(render(eventData),{
    url:'http://127.0.0.1:8765/logs',pretendToBeVisual:true,runScripts:'dangerously',
    beforeParse(w){
      w.setInterval=(fn,ms)=>{tick=fn;interval=ms;};
      w.fetch=async()=>{
        calls++;
        return {ok:!fail,text:async()=>render({...eventData,jobs:[...eventData.jobs,{...clip,id:'abc',completedAt:at(65),translatedTitle:'新文章'}]})};
      };
    },
  });
  t.after(()=>page.window.close());
  const {document:d,Event}=page.window;
  const byId=id=>d.getElementById(id);
  const visible=()=>[...d.querySelectorAll('article:not([hidden])')];
  const choose=(id,value)=>{byId(id).value=value;byId(id).dispatchEvent(new Event('change'));};
  assert.equal(interval,15000);
  choose('status','error');assert.equal(visible().length,3);
  choose('source','clip');assert.equal(visible().length,0);
  assert.equal(byId('empty').hidden,false);
  choose('status','success');choose('type','translate');
  byId('search').value='local';byId('search').dispatchEvent(new Event('input'));
  assert.equal(visible().length,1);
  visible()[0].querySelector('details').open=true;
  await tick();
  assert.equal(calls,1);
  assert.equal(visible().length,2);
  assert.match(visible()[0].textContent,/新文章/);
  assert.equal(visible()[1].querySelector('details').open,true);
  fail=true;
  await byId('refresh').onclick();
  assert.equal(byId('warning').hidden,false);
  assert.equal(visible().length,2);
  byId('auto').checked=false;tick();assert.equal(calls,2);
  fail=false;await byId('refresh').onclick();
  assert.equal(byId('warning').hidden,true);
  byId('clear').click();
  assert.ok(visible().length>2);
});

test('markup is escaped, raw data excluded and legacy figures bookmark selects only images',t=>{
  const html=renderRunLogs({...eventData,jobs:[{...job,translatedTitle:'</h3><script>bad()</script>',snapshot:'private-content'}]},'abc');
  assert.doesNotMatch(html,/private-content|<script>bad/);
  assert.match(html,/script nonce="abc"/);
  const page=new JSDOM(html,{url:'http://127.0.0.1:8765/logs#figures',runScripts:'dangerously'});
  t.after(()=>page.window.close());
  assert.equal(page.window.document.querySelector('#type').value,'figure');
  assert.equal(page.window.document.querySelectorAll('article:not([hidden])').length,1);
});
