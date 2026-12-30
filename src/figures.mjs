import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { requestTranslation } from './llm.mjs';
import { atomicJSON } from './state.mjs';
import { publish } from './note-files.mjs';

const exec = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex').slice(0,16);
const source = fileURLToPath(new URL('./figure.swift',import.meta.url));

async function helper(stateDir) {
  if (process.platform !== 'darwin') throw new Error('FIGURE_MAC_REQUIRED');
  const executable = join(stateDir, 'figure-' + hash(await readFile(source)));
  if ((await lstat(executable).catch(()=>null))?.isFile()) return executable;
  const temp = executable + '-' + randomUUID();
  try {
    await exec('/usr/bin/swiftc',['-O',source,'-o',temp],{ timeout:120000 });
    await rename(temp,executable);
  } finally { await rm(temp,{force:true}); }
  return executable;
}

// Join simple wrapped sentences before translating. Keep separate labels and
// table cells independent, and never extend the rectangle into another label.
function groupLines(labels) {
  const groups=[];
  for (const label of labels) {
    const prev=groups.at(-1);
    if (prev && !prev.rotation && !label.rotation && !prev.rows && prev.text.length>=25 && /[a-z,]$/.test(prev.text) && /^[a-z]/.test(label.text)) {
      const [[x,y],[w,h]]=prev.rect, [[a,b],[c,d]]=label.rect;
      const gap=y-b-d, left=Math.min(x,a), right=Math.max(x+w,a+c);
      if (Math.abs(x-a)<h*0.35 && Math.abs(h-d)<h*0.25 && gap>=-h*0.2 && gap<h*0.55 &&
          !labels.some(other=>{
            if (other===prev || other===label) return false;
            const [[ox,oy],[ow,oh]]=other.rect;
            return ox<right && ox+ow>left && oy<y+h && oy+oh>b;
          })) {
        groups[groups.length-1]={text:prev.text+' '+label.text,rect:[[left,b],[right-left,y+h-b]],rows:2};
        continue;
      }
    }
    groups.push(label);
  }
  return groups;
}

// Compare decimal quantities exactly, including Chinese large-number units.
// Keep ordering, percent signs and signs significant. No floating point rounding.
function quantities(value) {
  const scale = {thousand:3,million:6,billion:9,trillion:12,'千':3,'万':4,'百万':6,'千万':7,'亿':8,'十亿':9,'万亿':12};
  const regex = /([+−-]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s*(thousand\b|million\b|billion\b|trillion\b|万亿|十亿|百万|千万|千|万|亿))?(\s*[%％])?/gi;
  return [...value.matchAll(regex)].map(([,sign,integer,fraction='',unit,percent])=>{
    const digits = (integer.replaceAll(',','')+fraction).replace(/^0+/,'');
    const significant = digits.replace(/0+$/,'');
    const exponent = (scale[unit?.toLowerCase()] || 0) - fraction.length + digits.length - significant.length;
    return sign.replace('−','-')+(significant ? significant+'e'+exponent : '0')+(percent?'%':'');
  });
}

export function equalQuantities(source,target) {
  return JSON.stringify(quantities(source))===JSON.stringify(quantities(target));
}

function skip(report,reason,count=1) {
  report.skipped ??= {};
  report.skipped[reason]=(report.skipped[reason]||0)+count;
}

// Don't let the model decide which pixels to change. Check every replacement
// against its source and retain the original when protected text is missing.
export async function translatedLabels(input,provider,glossary='',request=requestTranslation,report={}) {
  const labels=groupLines(input);
  if(input.length>labels.length)report.joined=input.length-labels.length;
  const terms = glossary.split(/[,，\n]/).map(s=>s.trim()).filter(Boolean);
  const base = s=>s.normalize('NFD').replace(/\p{M}/gu,'');
  const accents = new Map(terms.filter(t=>base(t)!==t).map(t=>[base(t),t]));
  const segments = [], protectedWords = new Map();
  for (const [id,label] of labels.entries()) {
    const text = label.text.trim().replace(/^c\.\s*[Il1](\d{3})$/i,'circa 1$1').replace(/\bOpenAl\b/g,'OpenAI')
      .replace(/\bAl (?=wave|models?|agents?|systems?|tools?)\b/g,'AI ')
      .replace(/\p{L}+/gu,word=>accents.get(base(word)) ?? word);
    if (!/[a-zA-Z]{3}/.test(text) || text.length>200 || /[\p{Script=Han}\p{Script=Kana}\p{Script=Hangul}]/u.test(text)
        || /https?:|www\.|@|[{}_=<>]|\(\)|\w+\.\w+[(/]/.test(text)) {skip(report,'notEnglishOrCode');continue;}
    const words = [...text.matchAll(/\p{L}[\p{L}0-9+.-]*/gu)].map(m=>m[0].replace(/[.-]+$/,''));
    const keep = words.filter(w=>/^[A-Z]{2,}$|[a-z][A-Z]|\d/.test(w));
    for (const term of terms) {
      const pattern = new RegExp('(?<![\\p{L}\\d])'+term.replace(/[.*+?^$()|[\]\\]/g,'\\$&')+'(?![\\p{L}\\d])','giu');
      keep.push(...(text.match(pattern) || []));
    }
    if (keep.includes(text) || words.every(w=>keep.includes(w))) {skip(report,'protected');continue;}
    protectedWords.set(id,keep);
    segments.push({id,text});
  }
  if (!segments.length) return [];
  if (segments.length>48 || segments.reduce((sum,x)=>sum+x.text.length,0)>3500) {
    skip(report,'dense',segments.length);return [];
  }
  report.sent=segments.length;
  const output = await request(provider,segments,{figure:true,terms});
  const changes = [];
  for (const [i,{id,text}] of segments.entries()) {
    const translated = output[i].text.trim();
    if (output[i].id!==id || translated.length>220 || /[\p{Cc}\p{Cf}]/u.test(translated)) {skip(report,'invalid');continue;}
    if (!/\p{Script=Han}/u.test(translated)) {skip(report,'unchanged');continue;}
    if (protectedWords.get(id).some(w=>!translated.includes(w))) {skip(report,'protected');continue;}
    if (!equalQuantities(text,translated)) {skip(report,'quantity');continue;}
    const marker = /^•/.test(text);
    changes.push({...labels[id],...(marker?{leadingMarker:true}:{}),text:marker ? translated.replace(/^•\s*/,'') : translated});
  }
  return changes;
}

export async function translateFigure(bytes,{stateDir,provider,glossary='',request,report={}}) {
  const tool = await helper(stateDir);
  const temp = await mkdtemp(join(tmpdir(),'xmarks-figure-'));
  try {
    const input=join(temp,'source'), data=join(temp,'labels.json'), output=join(temp,'translated.png');
    await writeFile(input,bytes);
    const run=async args=>(await exec(tool,args,{timeout:30000,maxBuffer:512*1024})).stdout;
    const scan=JSON.parse(await run(['scan',input]));
    Object.assign(report,{recognized:scan.recognized,skipped:scan.skipped,sent:0,validated:0,drawn:0});
    const changes=await translatedLabels(scan.labels,provider,glossary,request,report);
    report.validated=changes.length;
    if (!changes.length) return null;
    await writeFile(data,JSON.stringify(changes));
    const {count,skipped}=JSON.parse(await run(['render',input,data,output]));
    report.drawn=count;
    for (const [reason,n] of Object.entries(skipped)) skip(report,reason,n);
    return count>0 ? {bytes:await readFile(output),count} : null;
  } finally { await rm(temp,{recursive:true,force:true}); }
}

// Only recognize the archiver's own relative links and content-addressed files.
// Never load arbitrary paths, remote URLs, or model-generated Markdown links.
export async function translateFigures(markdown, {vault,attachments,directory,id,stateDir,provider,glossary,convert=translateFigure}) {
  const folder = resolve(vault,attachments,id);
  const prefix = relative(directory,folder).split(sep).map(encodeURIComponent).join('/') + '/';
  const lines = markdown.split('\n');
  const figures = new Map();
  let fence;
  for (const [index,line] of lines.entries()) {
    const marker=line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence=marker;
      else if (marker.startsWith(fence)) fence=null;
      continue;
    }
    if (fence) continue;
    const target=line.match(/^(?:> *)* {0,3}!\[[^\n]*?\]\((.+)\)\s*$/)?.[1];
    if (!target?.startsWith(prefix)) continue;
    const file=target.slice(prefix.length);
    if (!/^[a-f0-9]{16}\.(?:png|jpg|webp|avif)$/.test(file)) continue;
    if (!figures.has(file)) figures.set(file,[]);
    figures.get(file).push(index);
  }
  const stats={total:figures.size,translated:0,labels:0,failed:0,details:[]};
  for (const [file,indices] of figures) {
    const report={file};
    stats.details.push(report);
    try {
      const path=join(folder,file);
      const info=await lstat(path);
      if (!info.isFile() || info.size>20*1024*1024 || !(await realpath(folder)).startsWith(await realpath(vault)+sep)) throw new Error('FIGURE_INVALID_PATH');
      const bytes=await readFile(path);
      if (!file.startsWith(hash(bytes)+'.')) throw new Error('FIGURE_CHANGED');
      const result=await convert(bytes,{stateDir,provider,glossary,report});
      if (!result) continue;
      const name=file.split('.')[0]+'.zh-CN.'+hash(result.bytes)+'.png';
      const dest=join(folder,name);
      try { await publish(dest,result.bytes); }
      catch (error) {
        if (error.code!=='EEXIST' || !(await lstat(dest)).isFile() || !(await readFile(dest)).equals(result.bytes)) throw error;
      }
      for (const index of indices) lines[index]=lines[index].replace(']('+prefix+file+')',()=>']('+prefix+name+')');
      stats.translated++;
      stats.labels+=result.count;
    } catch (e) {
      stats.failed++;
      stats.error=/^(LLM_[A-Z0-9_]+|FIGURE_[A-Z_]+)$/.test(e.message)?e.message:'FIGURE_PROCESS_FAILED';
      report.error=stats.error;
      if (/^LLM_(HTTP_(401|403|404|429)|NETWORK_OR_RESPONSE_ERROR)$/.test(stats.error) || stats.failed>=3) {
        for (const file of [...figures.keys()].slice(stats.details.length)) stats.details.push({file,error:'FIGURE_BATCH_ABORTED'});
        break;
      }
    }
  }
  return {markdown:lines.join('\n'),stats};
}


export async function saveFigureReport(stateDir,id,title,model,stats) {
  if (!stats.details?.length || !/^(?:[0-9]+|[a-f0-9]{20})$/.test(id)) return;
  await atomicJSON(join(stateDir,'figure-reports',id+'.json'),{
    time:new Date().toISOString(),title,model,details:stats.details,
  });
}
