import {lstat,mkdir,readFile,readdir,realpath} from 'node:fs/promises';
import {basename,join,resolve,relative,isAbsolute,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {readJSON,atomicJSON} from './state.mjs';
import {parseFrontmatter,findNote} from './note-files.mjs';
import {archive} from './archive.mjs';
import {clipImage,clipLinks} from './clipper-media.mjs';
import {safeError} from './sync.mjs';

export const clipInterval=10000;
const hash=text=>createHash('sha256').update(text).digest('hex');
const strings=value=>(Array.isArray(value)?value:[value]).filter(x=>typeof x==='string'&&x.trim());
const fail=code=>{throw new Error(code);};
const defaults={version:1,enabled:false,folder:'Clippings',originals:'50_Resources',files:{},seen:[]};

function child(vault,path) {
  const name=path?.trim();
  if(!name||isAbsolute(name)||/[\\\0\r\n]/.test(name)||name.split('/').some(p=>!p||p.startsWith('.')))fail('CLIP_DIRECTORY_INVALID');
  const dest=resolve(vault,name);
  if(!dest.startsWith(resolve(vault)+sep))fail('CLIP_DIRECTORY_INVALID');
  return relative(vault,dest);
}

export function checkClipFolders(config,settings){
  const folder=child(config.vault,settings.folder),originals=child(config.vault,settings.originals);
  const key=name=>resolve(config.vault,name).normalize('NFC').toLowerCase();
  if([config.notes,config.attachments,originals].some(name=>key(name)===key(folder))||key(originals)===key(config.attachments))fail('CLIP_DIRECTORY_CONFLICT');
  return {folder,originals};
}

async function directory(vault,name,create){
  let path=resolve(vault);
  if(create)await mkdir(path,{recursive:true});
  for(const part of child(vault,name).split(sep)){
    path=join(path,part);
    if(create)await mkdir(path).catch(e=>{if(e.code!=='EEXIST')throw e;});
    const info=await lstat(path);
    if(!info.isDirectory()||info.isSymbolicLink())fail('CLIP_DIRECTORY_INVALID');
  }
  if(!(await realpath(path)).startsWith(await realpath(vault)+sep))fail('CLIP_DIRECTORY_INVALID');
  return path;
}

async function list(input){
  const entries=await readdir(input,{withFileTypes:true});
  return entries.filter(e=>e.isFile()&&!e.name.startsWith('.')&&/\.md$/i.test(e.name)&&!(/\.zh-CN\.md$/i.test(e.name))).map(e=>e.name).sort();
}

function identity(meta){
  for(const candidate of [meta.url,meta.source]){
    if(typeof candidate!=='string'||!/^https?:\/\//i.test(candidate.trim()))continue;
    let url;try{url=new URL(candidate);}catch{continue;}
    if(url.username||url.password)continue;
    url.hash='';
    for(const name of [...url.searchParams.keys()])if(/^(?:utm_.*|fbclid|gclid)$/i.test(name))url.searchParams.delete(name);
    return {id:hash(url.href).slice(0,20),source:url.href};
  }
  fail('CLIP_URL_MISSING');
}

export function parseClip(text,name) {
  const parsed=parseFrontmatter(text.replace(/^\uFEFF/,''));
  if(!parsed)fail('CLIP_FRONTMATTER_INVALID');
  const {metadata:m}=parsed;
  if(m.translation_status==='completed'||m.content_type==='web-clip')fail('CLIP_GENERATED_NOTE');
  const {source,id}=identity(m);
  let markdown=parsed.body.trim();
  const heading=markdown.match(/^#\s+([^\n]+)(?:\n|$)/);
  const title=(strings(m.title)[0]||heading?.[1]||basename(name).replace(/\.md$/i,'')).trim().replace(/[\r\n]+/g,' ');
  if(heading&&heading[1].trim()===title)markdown=markdown.slice(heading[0].length).trimStart();
  if(!markdown||!title)fail('CLIP_BODY_MISSING');
  const plain=markdown.replace(/![[^\]]*\]\([^\n]*?\)|https?:\/\/\S+|```[\s\S]*?```/g,'').replace(/\s/g,'');
  const chinese=(plain.match(/\p{Script=Han}/gu)||[]).length/Math.max(1,plain.length)>0.25;
  const language=chinese&&!/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(markdown)?'zh':'und';
  const properties={...m,aliases:strings(m.aliases)};
  for(const key of ['tweet_id','archive_id','original_note','translation_status','translation_model','translation_provider','summary_status','summary_model','summary_provider','translated_at'])delete properties[key];
  if(m.url&&m.source&&m.source!==source)properties.clip_source=m.source;
  return {id,source,title,markdown,properties,language,kind:'web-clip',isX:false,
    tags:[...new Set([...strings(m.tags),'WebClipper'])],author:m.author||'',images:[],
    extractionStatus:'clipped-markdown',textLength:markdown.length,warnings:[]};
}

async function snapshot(file){
  const info=await lstat(file);
  if(!info.isFile()||info.size>5*1024*1024)fail('CLIP_FILE_INVALID');
  const text=await readFile(file,'utf8');
  return {text,digest:hash(text)};
}

export async function createClipper({stateDir,getConfig,enqueue,fetchImage,now=Date.now}){
  const path=join(stateDir,'clipper.json');
  let state=await readJSON(path,structuredClone(defaults)),lastScan=null,lastError=null,errorAt=null;
  if(state.version!==1||!state.files||!Array.isArray(state.seen))fail('CLIP_STATE_INVALID');
  const save=async next=>{await atomicJSON(path,next);state=next;};
  const active=()=>state.enabled&&getConfig().vault===state.vault;
  async function configure(form){
    const config=getConfig();
    if(form.get('enabled')!=='on'){
      await save({...state,enabled:false});lastError=null;return;
    }
    const settings=checkClipFolders(config,{folder:form.get('folder'),originals:form.get('originals')||state.originals});
    const input=await directory(config.vault,settings.folder,true);
    await directory(config.vault,settings.originals,true);
    const same=state.vault===config.vault&&state.folder===settings.folder;
    const next={...state,...settings,vault:config.vault,enabled:true,files:same?structuredClone(state.files):{},
      seen:state.vault===config.vault?[...state.seen]:[]};
    if(!same||!state.enabled){
      const seen=new Set(next.seen);
      for(const name of await list(input)){
        if(next.files[name]&&!next.files[name].absent)continue;
        next.files[name]={status:'baseline'};
        // Remember the source as well so a rename won't import old clippings.
        try {
          const {text}=await snapshot(join(input,name));
          const parsed=parseFrontmatter(text.replace(/^\uFEFF/,''));
          if(parsed)seen.add(identity(parsed.metadata).id);
        }catch{ /* Even incomplete historical files stay excluded. */ }
      }
      next.seen=[...seen];
    }
    await save(next);lastError=null;lastScan=null;
  }

  async function importClip(item,input,config,verify){
    const originalFolder=item.language==='zh'?config.notes:state.originals;
    const dest=await directory(config.vault,originalFolder,true);
    await directory(config.vault,config.notes,true);
    await directory(config.vault,join(config.attachments,item.id),true);
    const existing=await findNote(dest,item.id);
    // A manually saved note can have the same URL. Never enqueue it for edits.
    if(existing&&(existing.metadata.content_type!=='web-clip'||existing.metadata.archive_id!==item.id))return {status:'duplicate'};
    let result=existing?{notePath:existing.path}:null;
    if(!result){
      item.markdown=clipLinks(item.markdown,input,dest,item.images);
      result=await archive(item,{...config,notes:originalFolder,tags:item.tags,
        fetchImage:fetchImage||((url)=>clipImage(url,{input,vault:config.vault})),
        reportDir:join(stateDir,'reports'),beforePublish:verify});
    }
    await enqueue(result.notePath,originalFolder);
    return {status:'archived',id:item.id,title:item.title,completedAt:new Date(now()).toISOString(),failedImages:result.images?.filter(i=>i.status==='failed').length||0};
  }

  async function scan(){
    if(!active())return;
    try{
      const config=getConfig();
      checkClipFolders(config,state);
      const input=await directory(config.vault,state.folder,false);
      const names=await list(input);
      const files=structuredClone(state.files),seen=new Set(state.seen);
      let dirty=false,budget=config.maxJobs||10;
      for(const name of names){
        const previous=files[name]?.absent?undefined:files[name];
        if(previous&&previous.status!=='pending')continue;
        const file=join(input,name);
        const entry=previous;
        const started=now();
        try{
          const {text,digest}=await snapshot(file);
          if(!entry||entry.digest!==digest){
            files[name]={status:'pending',digest,since:now(),attempts:0,failures:entry?.failures};
            dirty=true;continue;
          }
          if(now()-entry.since<clipInterval||entry.nextAttempt>now()||budget<=0)continue;
          const item=parseClip(text,name);
          if(seen.has(item.id))files[name]={status:'duplicate'};
          else{
            budget--;
            files[name]=await importClip(item,input,config,async()=>{
              if((await snapshot(file)).digest!==digest)fail('CLIP_CHANGED');
            });
            files[name].archiveMs=now()-started;
            files[name].failures=entry.failures;
            seen.add(item.id);
          }
          dirty=true;
        }catch(e){
          if(e.message==='CLIP_GENERATED_NOTE'){
            files[name]={status:'duplicate'};dirty=true;continue;
          }
          const attempts=(entry?.attempts||0)+1;
          const failures=[...(entry?.failures||[]),{time:new Date(now()).toISOString(),error:safeError(e),ms:now()-started}].slice(-8);
          files[name]={...entry,status:'pending',attempts,failures,error:safeError(e),nextAttempt:now()+Math.min(3600000,30000*2**Math.min(attempts-1,7))};
          dirty=true;
        }
      }
      const present=new Set(names);
      for(const name of Object.keys(files)){
        if(present.has(name)||files[name].absent)continue;
        if(files[name].status==='pending')delete files[name];
        else files[name].absent=true;
        dirty=true;
      }
      if(dirty)await save({...state,files,seen:[...seen]});
      lastScan=new Date(now()).toISOString();lastError=null;
    }catch(e){lastError=safeError(e);errorAt=new Date(now()).toISOString();}
  }
  function status(){
    const all=Object.values(state.files),count=s=>all.filter(e=>e.status===s).length;
    return {enabled:active(),folder:state.folder,originals:state.originals,intervalSeconds:clipInterval/1000,
      baseline:count('baseline'),pending:count('pending'),archived:count('archived'),duplicate:count('duplicate'),
      failedImages:all.reduce((sum,e)=>sum+(e.failedImages||0),0),lastScan,
      errors:[...new Set([lastError,state.enabled&&!active()?'CLIP_VAULT_CHANGED':null,...all.map(e=>e.error)].filter(Boolean))]};
  }
  function logEntries(){
    return Object.entries(state.files).filter(([,f])=>f.completedAt||f.failures?.length).map(([name,f])=>({
      id:f.id, title:f.title||basename(name,'.md'), completedAt:f.completedAt, archiveMs:f.archiveMs,
      failures:f.failures, failedImages:f.failedImages, source:'clip',
    }));
  }
  const logStatus=()=>({...status(),directoryError:lastError,errorAt});
  return {active,configure,scan,status,logEntries,logStatus};
}
