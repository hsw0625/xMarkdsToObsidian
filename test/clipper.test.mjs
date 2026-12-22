import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {mkdtemp,mkdir,readFile,readdir,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {JSDOM} from 'jsdom';
import {createClipper,clipInterval,parseClip} from '../src/clipper.mjs';
import {clipImage,publicImageAddress} from '../src/clipper-media.mjs';
import {createTranslationQueue} from '../src/translation-queue.mjs';
import {readIdentifiedNote} from '../src/note-files.mjs';
import {readJSON,atomicJSON} from '../src/state.mjs';

const clip=(url,body='Some English article text here.')=>'---\nsource: web\nurl: "'+url+'"\ntags: [tutorial]\ncreated: 2026-10-01\n---\n\n'+body+'\n';
const settings=(folder='Clippings',originals='50_Resources')=>new URLSearchParams({enabled:'on',folder,originals});
const fixture=async t=>{
  const root=await mkdtemp(join(tmpdir(),'web-clip-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const vault=join(root,'vault'),stateDir=join(root,'state'),input=join(vault,'Clippings');
  const config={vault,notes:'Reading/中文',attachments:'raw/assets',maxJobs:10};
  const model={id:'local',name:'Q',model:'test'};
  const llm={enabled:true,providers:[model],activeProvider:'local',figureProvider:'local'};
  const queue=await createTranslationQueue({...config,stateDir,getConfig:()=>llm,
    translate:async body=>body.replace(/^\s*# .+/,'# 中文标题\n\n> [!summary] 摘要'),
    summarize:async()=> '这是中文摘要。',convertFigure:async bytes=>({bytes:Buffer.concat([bytes,Buffer.from('zh')]),count:2})});
  let time=50000;
  const options={stateDir,getConfig:()=>config,enqueue:queue.enqueue,now:()=>time};
  await mkdir(input,{recursive:true});
  const watch=await createClipper(options);
  return {options,watch,queue,config,vault,root,stateDir,input,tick:()=>{time+=clipInterval;}};
};

test('clipper baselines existing files, ignores edits and renames, waits for stable writes and deduplicates by URL across restarts',async t=>{
  const h=await fixture(t);
  const {watch,input}=h;
  await writeFile(join(input,'old.md'),clip('https://example.org/old'));
  await watch.configure(settings());
  assert.equal(watch.status().baseline,1);
  await writeFile(join(input,'old.md'),clip('https://example.org/newtitle'));
  await writeFile(join(input,'copy.md'),clip('https://example.org/old'));
  const path=join(input,'paper.md');
  await writeFile(path,'partial');
  await watch.scan();h.tick();
  await writeFile(path,clip('https://example.org/article?utm_source=reader#intro'));
  await watch.scan();
  assert.equal(watch.status().duplicate,1);
  assert.equal(watch.status().pending,1);
  assert.equal(watch.status().archived,0);
  h.tick();
  const resumed=await createClipper(h.options);
  await resumed.scan();
  assert.equal(resumed.status().archived,1);
  assert.equal(h.queue.summary().pending,1);
  await rename(path,join(input,'renamed.md'));
  await writeFile(join(input,'same.md'),clip('https://example.org/article'));
  await resumed.scan();h.tick();await resumed.scan();
  assert.equal(resumed.status().duplicate,3);
  assert.deepEqual(await readdir(join(h.vault,'50_Resources')),['paper.md']);
  assert.equal(h.queue.summary().pending,1);
  const source=await readIdentifiedNote(join(h.vault,'50_Resources','paper.md'));
  assert.equal(source.metadata.source,'https://example.org/article');
  assert.equal(source.metadata.clip_source,'web');
  assert.equal(source.metadata.created,'2026-10-01');
  assert.deepEqual(source.metadata.tags,['tutorial','WebClipper']);
});

test('foreign clips preserve the source, rebase notes, localize images and invoke the configured figure translator',async t=>{
  const h=await fixture(t);
  const bytes=Buffer.from([137,80,78,71,13,10,26,10]);
  let calls=0;
  const watch=await createClipper({...h.options,fetchImage:async url=>{
    calls++;if(url.includes('broken'))throw Error('unavailable');
    return {bytes,mime:'image/png'};
  }});
  await watch.configure(settings('Clippings','Docs/Original texts/English'));
  const body=clip('https://example.org/post','# My (post)\n\nRead this.\n\n![graph](https://cdn.example.org/graph.png)\n\n![oops](https://cdn.example.org/broken.jpg)\n\n~~~\n![graph](https://cdn.example.org/graph.png)\n~~~');
  const path=join(h.input,'clip.md');
  await writeFile(path,body);
  await watch.scan();h.tick();await watch.scan();
  assert.equal(calls,2);
  assert.equal(watch.status().failedImages,1);
  await h.queue.run();
  assert.equal(h.queue.summary().completed,1);
  const original=await readIdentifiedNote(join(h.vault,'Docs/Original texts/English/My (post).md'));
  const target=await readIdentifiedNote(join(h.vault,h.config.notes,'中文标题.zh-CN.md'));
  assert.equal(original.id,target.id);
  assert.equal(target.metadata.original_note,'[[Docs/Original texts/English/My (post)]]');
  assert.ok(target.text.includes('[查看原文](../../Docs/Original%20texts/English/My%20%28post%29.md)'));
  assert.match(original.body,/!\[graph\]\(\.\.\/\.\.\/\.\.\/raw\/assets\/[a-f0-9]{20}\/[a-f0-9]{16}\.png\)/);
  assert.match(target.body,/!\[graph\]\(\.\.\/\.\.\/raw\/assets\/[a-f0-9]{20}\/[a-f0-9]{16}\.zh-CN\.[a-f0-9]{16}\.png\)/);
  assert.ok(target.body.includes('![oops](https://cdn.example.org/broken.jpg)'));
  assert.ok(target.body.includes('~~~\n![graph](https://cdn.example.org/graph.png)'));
  assert.equal(await readFile(path,'utf8'),body);
  assert.equal((await readdir(join(h.vault,h.config.attachments,original.id))).length,2);
});

test('new Chinese clips receive only summaries, invalid files can be completed and retried, switching directories baselines again',async t=>{
  const h=await fixture(t),watch=h.watch;
  await watch.configure(settings());
  await writeFile(join(h.input,'bad.md'),'not yet valid');
  await writeFile(join(h.input,'中文.md'),'---\nsource: https://example.org/zh\n---\n这是中文测试文章，内容不需要翻译。');
  await watch.scan();h.tick();await watch.scan();
  assert.deepEqual(watch.status().errors,['CLIP_FRONTMATTER_INVALID']);
  await h.queue.run();
  const saved=await readIdentifiedNote(join(h.vault,h.config.notes,'中文.md'));
  assert.match(saved.text,/这是中文摘要/);
  assert.equal(saved.translated,false);
  await writeFile(join(h.input,'bad.md'),clip('https://example.org/recovered'));
  await watch.scan();h.tick();await watch.scan();
  assert.equal(watch.status().archived,2);
  assert.deepEqual(watch.status().errors,[]);
  await watch.configure(new URLSearchParams());
  assert.equal(watch.active(),false);
  await mkdir(join(h.vault,'New clips'));
  await writeFile(join(h.vault,'New clips','first.md'),clip('https://example.org/first'));
  await watch.configure(settings('New clips'));
  assert.equal(watch.status().baseline,1);
  await writeFile(join(h.vault,'New clips','second.md'),clip('https://example.org/second'));
  await watch.configure(settings('New clips'));
  await watch.scan();h.tick();await watch.scan();
  assert.equal(watch.status().archived,1);
});

test('untrusted paths and private media addresses are refused and config saves are atomic',async t=>{
  const h=await fixture(t);
  await h.watch.configure(settings());
  await symlink(h.root,join(h.vault,'escape'));
  for(const path of ['../bad','/tmp','escape',h.config.notes,h.config.attachments,'.obsidian','50_Resources']){
    await assert.rejects(h.watch.configure(settings(path)),/CLIP_DIRECTORY/);
  }
  assert.equal((await readJSON(join(h.stateDir,'clipper.json'))).folder,'Clippings');
  await assert.rejects(clipImage('../../outside.png',h),/IMAGE_OUTSIDE_VAULT/);
  for(const address of ['127.0.0.1','10.0.0.1','169.254.169.254','192.168.1.22']){
    await assert.rejects(publicImageAddress(new URL('https://example.org'),async()=>({address})),/IMAGE_ADDRESS_INVALID/);
  }
  assert.throws(()=>parseClip(clip('file:///etc/file'),'file.md'),/CLIP_URL_MISSING/);
});

test('live console sets the baseline without X credentials and persists the listener',async t=>{
  const h=await fixture(t);
  await writeFile(join(h.input,'history.md'),clip('https://example.org/history'));
  await atomicJSON(join(h.stateDir,'config.json'),{...h.config,tags:[],intervalSeconds:300,maxPages:5});
  const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));
  const port=probe.address().port;await new Promise(r=>probe.close(r));
  const base='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['src/watch.mjs','--state-dir',h.stateDir,'--port',String(port)],{stdio:'ignore'});
  t.after(async()=>{if(child.exitCode===null){const stopped=once(child,'exit');child.kill('SIGTERM');await stopped;}});
  let page;
  for(let i=0;i<80&&!page;i++){try{page=await (await fetch(base)).text();}catch{await new Promise(r=>setTimeout(r,50));}}
  const win=new JSDOM(page).window;
  const fields=new URLSearchParams([...new win.FormData(win.document.querySelector('form[action="/clipper"]'))]);
  const submit=body=>fetch(base+'/clipper',{method:'POST',headers:{origin:base},body,redirect:'manual'});
  assert.equal((await submit(new URLSearchParams({csrf:'wrong'}))).status,403);
  fields.set('enabled','on');
  assert.equal((await submit(fields)).status,303);
  const status=await (await fetch(base+'/status')).json();
  assert.equal(status.configured,false);
  assert.equal(status.clipper.baseline,1);
  assert.equal(status.clipper.enabled,true);
  assert.equal((await createClipper(h.options)).active(),true);
  assert.doesNotMatch(JSON.stringify(status),/history.md|example.org/);
  win.close();
});

test('changes while downloading prevent publication and a later new clip can reuse a removed filename',async t=>{
  const h=await fixture(t),file=join(h.input,'post.md');
  const watch=await createClipper({...h.options,fetchImage:async()=>{
    await writeFile(file,clip('https://example.org/1','Finished text after sync.'));
    throw new Error('unavailable');
  }});
  await watch.configure(settings());
  await writeFile(file,clip('https://example.org/1','Incomplete text ![](https://example.org/1.png)'));
  await watch.scan();h.tick();await watch.scan();
  assert.deepEqual(watch.status().errors,['CLIP_CHANGED']);
  assert.equal(h.queue.summary().pending,0);
  assert.deepEqual(await readdir(join(h.vault,'50_Resources')),[]);
  await watch.scan();h.tick();await watch.scan();
  assert.equal(h.queue.summary().pending,1);
  assert.match(await readFile(join(h.vault,'50_Resources/post.md'),'utf8'),/Finished text/);
  await rm(file);await watch.scan();
  await writeFile(file,clip('https://example.org/2'));
  await watch.scan();h.tick();await watch.scan();
  assert.equal(h.queue.summary().pending,2);
  assert.equal((await readdir(join(h.vault,'50_Resources'))).length,2);
});

test('skip generated notes and matching manual notes without modifying them or enqueuing translations',async t=>{
  const h=await fixture(t);
  await h.watch.configure(settings());
  const manual=join(h.vault,'50_Resources','manual.md');
  const text='---\nsource: https://example.org/1\n---\nManual version.';
  await writeFile(manual,text);
  await writeFile(join(h.input,'duplicate.md'),clip('https://example.org/1'));
  await writeFile(join(h.input,'generated.md'),text.replace('source:', 'content_type: web-clip\nsource:'));
  await h.watch.scan();h.tick();await h.watch.scan();
  assert.equal(h.watch.status().duplicate,2);
  assert.equal(h.queue.summary().pending,0);
  assert.equal(await readFile(manual,'utf8'),text);
});
