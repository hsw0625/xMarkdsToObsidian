import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {requestTranslation,summarizeMarkdown} from '../src/llm.mjs';
import {translateMarkdown} from '../src/translate-markdown.mjs';
import {createTranslationQueue,parseNote} from '../src/translation-queue.mjs';
import {appendTopics,mergeTags,topicTags,tagVocabulary} from '../src/tags.mjs';

const local={id:'q',name:'Q',model:'Q4',type:'openai',baseURL:'http://127.0.0.1:8000/v1'};
const tags=['claude-code','软件测试','代码审查'];
const request=async(p,segments,opts)=>Object.assign(segments.map(({id})=>({id,text:'译文内容'})),{summary:'测试文章摘要',tags:opts.tagVocabulary?tags:undefined});

test('topic tags canonicalize existing names, drop invalid labels and preserve user and source tags',()=>{
  assert.deepEqual(topicTags(['#ClaudeCode','claude-code','X收藏','WebClipper','123','bad space','软件测试','代码审查','x\ny'],['claude-code']),tags);
  assert.deepEqual(mergeTags(['X收藏','ClaudeCode','个人/精读'],tags),['X收藏','ClaudeCode','个人/精读','软件测试','代码审查']);
  for(const invalid of [null,{},'one',['a','test'],['A#','abc','xyz']])assert.deepEqual(topicTags(invalid),[]);
  assert.equal(topicTags([...tags,'反思','观察','总结']).length,5);
  assert.deepEqual(topicTags(['MCP Apps','MCP Events','Claude Code'],['claude-code']),['MCP-Apps','MCP-Events','claude-code']);
});

test('tag writes retain line endings, comments, fields and body, and are idempotent',()=>{
  for(const eol of ['\r\n','\n'])for(const field of ['tags:\n  - X收藏','tags: [X收藏] # comment','tags: X收藏']){
    const text=('---\n'+field+'\nother: "004" # keep\n---\n# Title\n\n![[file]]\n').replaceAll('\n',eol);
    const after=appendTopics(text,tags);
    assert.deepEqual(parseNote(after).metadata.tags,['X收藏',...tags]);
    assert.equal(after.slice(after.indexOf('other:')),text.slice(text.indexOf('other:')));
    assert.equal(appendTopics(after,tags),after);
    if(field.includes('comment'))assert.match(after,/# comment/);
  }
});

test('existing tag hints stay local and malformed or missing tags do not invalidate translation',async()=>{
  for(const baseURL of [local.baseURL,'https://example.org/v1']){
    for(const supplied of [undefined,12,{},tags]){
      const result=await requestTranslation({...local,baseURL},[{id:1,text:'body'}],{withSummary:true,tagVocabulary:['私人标签'],fetchImpl:async(url,opts)=>{
        const {messages}=JSON.parse(opts.body);
        assert.ok(messages[0].content.includes('"tags"'));
        assert.equal(messages[1].content.includes('私人标签'),baseURL===local.baseURL);
        const content=JSON.stringify({segments:[{id:1,text:'正文'}],summary:'摘要',tags:supplied});
        return Response.json({choices:[{finish_reason:'stop',message:{content}}]});
      }});
      assert.deepEqual(result.tags,supplied===tags?tags:[]);
      assert.equal(result.summary,'摘要');
    }
  }
});

test('single batch, long translation and long Chinese summary request tags only at final stage, with cache reuse',async()=>{
  for(const n of [1,25]){
    const calls=[],cache={};
    const options={cache,withSummary:true,tagVocabulary:[],request:async(p,s,opts)=>{
      calls.push(!!opts.tagVocabulary);return request(p,s,opts);
    }};
    const body=Array(n).fill('The content of the article.').join('\n');
    await translateMarkdown(body,local,options);
    await translateMarkdown(body,local,options);
    assert.deepEqual(calls,n===1?[true]:[false,false,true]);
    assert.deepEqual(cache.topics,tags);
  }
  const calls=[];
  let chosen;
  await summarizeMarkdown('文'.repeat(12500),local,{tagVocabulary:[],request:async(p,s,opts)=>{
    calls.push(!!opts.tagVocabulary);return request(p,s,opts);
  },onTags:t=>{chosen=t;}});
  assert.deepEqual(calls,[false,false,true]);assert.deepEqual(chosen,tags);
});

test('queue adds the same topics to web clip pairs, protects edited originals and tags Chinese notes',async t=>{
  const vault=await mkdtemp(join(tmpdir(),'tag-queue-'));
  t.after(()=>rm(vault,{recursive:true,force:true}));
  const notes='read',dir=join(vault,notes),sources=join(vault,'foreign');
  await mkdir(dir);await mkdir(sources);
  await writeFile(join(dir,'manual.md'),'---\ntags: [claude-code, unrelated]\n---\nUnrelated note.');
  assert.deepEqual(await tagVocabulary([dir],'Claude Code'),['claude-code']);
  const q=await createTranslationQueue({stateDir:join(vault,'state'),vault,notes,
    getConfig:()=>({enabled:true,providers:[local],activeProvider:local.id}),
    translate:(md,p,opts)=>translateMarkdown(md,p,{...opts,request}),
    summarize:(md,p,opts)=>summarizeMarkdown(md,p,{...opts,request})});
  const clip='---\ncontent_type: web-clip\narchive_id: "aaaaaaaaaaaaaaaaaaaa"\ntags: [WebClipper, 重点]\n---\n# Title\nClaude Code';
  const file=join(sources,'original.md');
  await writeFile(file,clip);await q.enqueue(file,'foreign');
  const chinese=join(dir,'chinese.md');
  await writeFile(chinese,'---\ntweet_id: "12"\noriginal_language: zh\ntags: [X收藏]\n---\n# 中文\n主题');
  await q.enqueue(chinese);await q.run();
  assert.equal(q.summary().completed,2);
  const meta=async f=>parseNote(await readFile(f,'utf8')).metadata;
  assert.deepEqual((await meta(file)).tags,['WebClipper','重点',...tags]);
  assert.deepEqual((await meta(join(dir,'译文内容.zh-CN.md'))).tags,(await meta(file)).tags);
  assert.deepEqual((await meta(chinese)).tags,['X收藏',...tags]);
  const edited=join(dir,'edited.md');
  await writeFile(edited,'---\ntweet_id: "13"\ntags: [X收藏]\n---\n# Updated');
  await q.enqueue(edited);
  const personal=(await readFile(edited,'utf8'))+'\nUser edits';
  await writeFile(edited,personal);await q.run();
  assert.equal(q.summary().completed,3);
  assert.equal(await readFile(edited,'utf8'),personal);
  assert.equal((await q.recentFailures())[0].failures[0].error,'TAG_ORIGINAL_CHANGED');
});
