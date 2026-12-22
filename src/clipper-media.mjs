import {lookup} from 'node:dns/promises';
import {get as httpGet} from 'node:http';
import {get as httpsGet} from 'node:https';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {resolve,relative,sep} from 'node:path';
import {randomUUID} from 'node:crypto';

const limit = 20 * 1024 * 1024;

// Image URLs come from synced files. Pin each request (including redirects)
// to a public IPv4 address and never attach browser or service credentials.
export async function publicImageAddress(url,lookupHost=lookup) {
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.port||url.hostname.startsWith('[')) throw new Error('IMAGE_URL_INVALID');
  const {address}=await lookupHost(url.hostname,{family:4});
  const [a,b]=address.split('.').map(Number);
  if(!a||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||(a===169&&b===254)||
     (a===172&&b>=16&&b<=31)||(a===192&&(b===0||b===168))||(a===198&&(b===18||b===19))) throw new Error('IMAGE_ADDRESS_INVALID');
  return address;
}

async function remoteImage(url) {
  const signal=AbortSignal.timeout(30000);
  for(let n=0;n<=3;n++) {
    const address=await publicImageAddress(url);
    const get=url.protocol==='https:'?httpsGet:httpGet;
    const res=await new Promise((ok,fail)=>{
      get(url,{signal,agent:false,family:4,lookup:(_name,_opts,cb)=>cb(null,address,4),
        headers:{accept:'image/*','user-agent':'Mozilla/5.0 (compatible; WebClipper/1.0)'}},ok).on('error',fail);
    });
    try {
      if([301,302,303,307,308].includes(res.statusCode)&&res.headers.location) {
        url=new URL(res.headers.location,url);continue;
      }
      if(res.statusCode!==200)throw new Error('IMAGE_HTTP_ERROR');
      const chunks=[];let size=0;
      for await(const part of res) {
        size+=part.length;
        if(size>limit)throw new Error('IMAGE_TOO_LARGE');
        chunks.push(part);
      }
      // archive() also verifies the image signature before publishing.
      return {bytes:Buffer.concat(chunks),mime:res.headers['content-type']||'image/unknown'};
    } finally {res.destroy();}
  }
  throw new Error('IMAGE_REDIRECT_LIMIT');
}

export async function clipImage(url,{vault,input}) {
  if(/^https?:\/\//i.test(url))return remoteImage(new URL(url));
  const file=resolve(input,decodeURIComponent(url));
  if(!file.startsWith(resolve(vault)+sep)||!(await realpath(file)).startsWith(await realpath(vault)+sep))throw new Error('IMAGE_OUTSIDE_VAULT');
  const info=await lstat(file);
  if(!info.isFile()||info.size>limit)throw new Error('IMAGE_FILE_INVALID');
  return {bytes:await readFile(file),mime:'image/local'};
}

const encodePath=value=>value.split(sep).map(s=>encodeURIComponent(s).replaceAll('(','%28').replaceAll(')','%29')).join('/');
export function relativeLink(from,to) {
  return encodePath(relative(from,to));
}

// Preserve code examples. Rebase relative targets when moving a Markdown note
// between directories, including when publishing the translated counterpart.
export function clipLinks(body,from,to,images) {
  const refs=new Map();
  let fence;
  return body.split('\n').map(line=>{
    const marker=line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})/)?.[1];
    if(marker) {
      if(!fence)fence=marker;
      else if(marker.startsWith(fence))fence=null;
      return line;
    }
    if(fence||/^(?: {4}|\t)/.test(line))return line;
    return line.replace(/(`+)[^`]*?\1|(!?)\[([^\]\n]*)\]\((<[^>]+>|(?:[^()\s]|\([^()]*\))+)(?:\s+"[^"]*")?\)/g,(all,code,bang,alt,target)=>{
      if(code)return all;
      let url=target.replace(/^<|>$/g,'');
      if(url.startsWith('//'))url='https:'+url;
      const remote=/^https?:\/\//i.test(url);
      if(!remote&&/^(?:[a-z][a-z\d+.-]*:|[#/])/i.test(url))return all;
      let fallback=url;
      if(!remote){
        const [path]=url.split(/[?#]/);
        try{fallback=relativeLink(to,resolve(from,decodeURIComponent(path)))+url.slice(path.length);}
        catch{return all;}
      }
      if(!images||!bang)return all.replace(']('+target,()=>']('+fallback);
      if(!refs.has(url)){
        const ref={url,marker:'clip-'+randomUUID(),fallback};
        refs.set(url,ref);images.push(ref);
      }
      return '!['+alt+']('+refs.get(url).marker+')';
    });
  }).join('\n');
}
