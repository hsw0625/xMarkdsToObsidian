import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { translatedLabels } from '../src/figures.mjs';
import { createTranslationQueue } from '../src/translation-queue.mjs';

test('figure labels retain OCR coordinates, names, numbers, acronyms and code',async()=>{
  const labels=['OpenAI revenue','GPT-5 cost','Apple growth','API requests','applyDiscount()','7.9% rise','2025','Claude Code','AI tools','中文 cloud'].map((text,i)=>({text,rect:[[10,i*25],[150,20]]}));
  const translations=['OpenAI 收入','GPT-5 成本','苹果增长','请求','', '增长 79%','','','AI 工具'];
  const result=await translatedLabels(labels,{},'Apple，Claude Code',async(_,segments,options)=>{
    assert.deepEqual(options,{figure:true,terms:['Apple','Claude Code']});
    assert.deepEqual(segments.map(s=>s.id),[0,1,2,3,5,8]);
    return segments.map(({id})=>({id,text:translations[id],rect:[[0,0],[1,1]]}));
  });
  assert.deepEqual(result,[0,1,8].map(i=>({rect:labels[i].rect,text:translations[i]})));
});

for (const mode of ['enabled','disabled','error']) test('figure translation in queue: '+mode,async t=>{
  const vault=await mkdtemp(join(tmpdir(),'xmarks-test-'));
  t.after(()=>rm(vault,{recursive:true,force:true}));
  const attachments='图 片', notes='notes', stateDir=join(vault,'state');
  const dir=join(vault,attachments,'321'), directory=join(vault,notes);
  await mkdir(dir,{recursive:true});await mkdir(directory);
  const hash=b=>createHash('sha256').update(b).digest('hex').slice(0,16);
  const source=Buffer.from('image'), result=Buffer.from('translated');
  const file=hash(source)+'.jpg', prefix='../'+encodeURIComponent(attachments)+'/321/';
  await writeFile(join(dir,file),source);
  const link='![chart]('+prefix+file+')', note=join(directory,'sample.md');
  const unsafe=hash('outside')+'.jpg';
  await writeFile(join(vault,'outside'),'outside');
  await symlink(join(vault,'outside'),join(dir,unsafe));
  const body=['# Title',link,link,'~~~',link,'~~~','![bad]('+prefix+unsafe+')','![remote](https://example.org/sample.jpg)'].join('\n');
  const text='---\ntweet_id: "321"\noriginal_language: und\n---\n'+body;
  await writeFile(note,text);
  const config={enabled:true,providers:[{id:'a',model:'A'},{id:'b',model:'B'}],activeProvider:'a',figureProvider:mode==='disabled'?'':'b',figureTerms:'Acme'};
  let calls=0;
  const queue=await createTranslationQueue({vault,notes,attachments,stateDir,getConfig:()=>config,translate:async md=>md,convertFigure:async (bytes,options)=>{
    calls++;
    assert.deepEqual(bytes,source);
    assert.equal(options.provider.id,'b');
    assert.equal(options.glossary,'Acme');
    if (mode==='error') throw new Error('LLM_HTTP_404');
    return {bytes:result,count:2};
  }});
  await queue.enqueue(note);
  await queue.run();
  assert.equal(queue.summary().completed,1);
  assert.equal(calls,mode==='disabled'?0:1);
  assert.equal(await readFile(note,'utf8'),text);
  assert.deepEqual(await readFile(join(dir,file)),source);
  const output=await readFile(join(directory,'Title.zh-CN.md'),'utf8');
  assert.equal(output.split(link).length-1,mode==='enabled'?1:3);
  assert.ok(output.includes('![bad]('+prefix+unsafe+')'));
  if (mode==='enabled') {
    const png=hash(source)+'.zh-CN.'+hash(result)+'.png';
    assert.equal(output.split(prefix+png).length-1,2);
    assert.deepEqual(await readFile(join(dir,png)),result);
  } else assert.equal((await readdir(dir)).length,2);
  if (mode==='error') assert.equal((await queue.recentFailures())[0].failures.at(-1).phase,'figure');
});

test('wrapped captions translate as one sentence within the same combined box',async()=>{
  const lines=[{text:'The test takes a known input and checks',rect:[[12,80],[400,25]]},{text:'its output',rect:[[13,55],[80,21]]}];
  const result=await translatedLabels(lines,{},'',async(_,segments)=>{
    assert.deepEqual(segments,[{id:0,text:'The test takes a known input and checks its output'}]);
    return [{id:0,text:'测试用已知输入检查输出'}];
  });
  assert.deepEqual(result,[{text:'测试用已知输入检查输出',rows:2,rect:[[12,55],[400,50]]}]);
});

test('glossary restores accent variants without matching parts of other words',async()=>{
  const lines=[{text:'Erdos problems',rect:[[10,80],[400,25]]},{text:'paid subscriptions',rect:[[13,10],[80,21]]}];
  const result=await translatedLabels(lines,{},'Erdős, AI, C++',async(_,segments)=>{
    assert.equal(segments[0].text,'Erdős problems');
    return [{id:0,text:'Erdős 问题'},{id:1,text:'付费订阅'}];
  });
  assert.equal(result.length,2);
});
