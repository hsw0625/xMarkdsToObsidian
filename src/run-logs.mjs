import { readJSON } from './state.mjs';
import { open,readdir } from 'node:fs/promises';
import { renderTimeline } from './log-page.mjs';
import { basename,join } from 'node:path';

const syncLimit = 30;
const tailBytes = 64 * 1024;
const descriptions = {
  LLM_INVALID_JSON: '模型回复无法解析为 JSON',
  LLM_INVALID_OUTPUT: '模型没有返回文本',
  LLM_SEGMENT_MISMATCH: '译文段数、编号或文本格式不符合要求',
  LLM_MARKUP_CHANGED: '模型改动了 Markdown 占位符',
  LLM_INVALID_SUMMARY: '摘要为空或不符合中文摘要格式',
  LLM_NOT_TRANSLATED: '模型原样返回了待翻译文本',
  LLM_INCOMPLETE_OUTPUT: '模型未正常完成输出',
  LLM_NETWORK_OR_RESPONSE_ERROR: '连接、超时或接口响应格式异常',
  LLM_ALL_PROVIDERS_FAILED: '本轮所有模型均失败',
};
const jsonReasons = {
  trailing_content: 'JSON 对象后还有额外内容',
  invalid_escape: 'JSON 字符串含有无效转义或未转义的控制字符',
  unclosed_json: 'JSON 结构或字符串未闭合',
};
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const formatTime = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short', timeStyle: 'medium', hour12: false,
});
const timestamp = value => Number.isFinite(Date.parse(value)) ? formatTime.format(new Date(value)) : '时间未记录';
const errorCode = value => typeof value === 'string' && /^[A-Z][A-Z_0-9]{1,79}$/.test(value) ? value : '';

export async function readRecentSync(stateDir) {
  let file;
  try {
    file = await open(join(stateDir, 'service.log'), 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - tailBytes);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    if (start) lines.shift();

    const records = [];
    for (const line of lines.reverse()) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.checkBookmarks===false) continue;
      if (!Number.isFinite(Date.parse(entry?.time)) || !Number.isInteger(entry?.completed)) continue;
      records.push({
        time: entry.lastError || entry.scanInProgress || !Number.isFinite(Date.parse(entry.lastScanAt)) ? entry.time : entry.lastScanAt,
        known: Number.isInteger(entry.knownBookmarks) ? entry.knownBookmarks : null,
        completed: entry.completed,
        pending: Number.isInteger(entry.pending) ? entry.pending : null,
        error: errorCode(entry.lastError),
        jobErrors: Array.isArray(entry.jobErrors) ? entry.jobErrors.map(errorCode).filter(Boolean) : [],
      });
      if (records.length === syncLimit) break;
    }
    return records;
  } finally {
    await file.close();
  }
}

function describeError(code, reason) {
  const safe = errorCode(code);
  if (!safe) return '操作失败';
  const detail = descriptions[safe] || (safe.startsWith('LLM_HTTP_') ? '模型接口返回 HTTP ' + safe.slice(9) : '');
  const cause = safe === 'LLM_INVALID_JSON' ? jsonReasons[reason] : '';
  return [safe, detail, typeof cause === 'string' ? cause : ''].filter(Boolean).join(' · ');
}

const figureReasons = {
  confidence:'识别置信度低', geometry:'方向或尺寸不合适', overlap:'文字框重叠',
  notEnglishOrCode:'数字、代码或非英文', protected:'专名或保留词', unchanged:'模型保留英文',
  invalid:'返回格式异常', quantity:'数量校验未通过', dense:'标注过密',
  background:'背景或边界不安全', fit:'文字放不下',
};

export async function readFigureReports(dir) {
  const folder = join(dir,'figure-reports');
  const names = await readdir(folder,{withFileTypes:true}).catch(()=>[]);
  const reports = [];
  for (const entry of names) {
    if (!entry.isFile() || !/^(?:\d+|[a-f0-9]{20})\.json$/.test(entry.name)) continue;
    const report = await readJSON(join(folder,entry.name)).catch(()=>null);
    if (Array.isArray(report?.details) && report.details.every(d=>d && typeof d==='object') && typeof report.time==='string' && Number.isFinite(Date.parse(report.time))) reports.push({...report,id:entry.name.slice(0,-5)});
  }
  return reports.sort((a,b)=>b.time.localeCompare(a.time)).slice(0,20);
}

function duration(ms) {
  if (!Number.isFinite(ms) || ms<0) return '';
  if (ms<1000) return Math.round(ms)+' 毫秒';
  const seconds=Math.round(ms/1000);
  return seconds<60 ? seconds+' 秒' : Math.floor(seconds/60)+' 分 '+seconds%60+' 秒';
}
const joinInfo = (...items)=>items.filter(Boolean).join(' · ');
const elapsed = (start,end)=>duration(Date.parse(end)-Date.parse(start));
function reason(f) {
  const stage = f.phase==='figure' ? '配图翻译' : f.phase==='tags' ? '原文标签写入' :
    f.phase==='summary' ? '摘要' : f.batch ? '翻译第 '+f.batch+' 批' : '翻译';
  return joinInfo(f.model,stage,duration(f.ms),describeError(f.error,f.reason));
}
function figureLine(d,i) {
  const reasons = Object.entries(d.skipped||{}).map(([key,n])=>(figureReasons[key]||key)+' '+n);
  if (d.joined) reasons.push('合并换行 '+d.joined);
  if (d.error) reasons.push(describeError(d.error));
  const metrics = d.recognized===0 ? '未识别到文字' : d.recognized==null ? '未完成' :
    '识别 '+d.recognized+' · 送译 '+d.sent+' · 校验通过 '+d.validated+' · 绘制 '+d.drawn;
  return '图 '+(i+1)+'　'+metrics+(reasons.length?'（'+reasons.join('，')+'）':'');
}

// Build a display-only projection. Never serialize raw sync state, paths,
// provider configuration or article content into the page.
export function buildTimeline({jobs=[], archives=[], figures=[], sync=[], clipper}) {
  const events=[];
  const articles=new Map(jobs.map(j=>[j.id,j]));
  const clips=new Set(archives.filter(a=>a.source==='clip').map(a=>a.id));
  const reported=new Set(figures.map(f=>f.id));
  const add=(base,time,type,status,info,details=[])=>{
    events.push({id:base.id,title:base.title,source:base.source||'x',time,type,status,info,details});
  };
  for (const a of archives) {
    const title=a.title || (a.notePath && basename(a.notePath,'.md')) || articles.get(a.id)?.title || '书签 '+a.id;
    const base={id:a.id,source:a.source,title};
    for (const f of a.failures||[]) {
      add(base,f.time,'archive','error',joinInfo(describeError(f.error),duration(f.ms),a.completedAt?'后续已归档':'等待重试'));
    }
    if (a.completedAt) {
      add(base,a.completedAt,'archive','success',joinInfo(a.reused?'已存在，沿用原文':'原文已保存',
        a.failedImages && a.failedImages+' 张图片保留原链接',duration(a.archiveMs)));
    } else if (a.lastError && !a.failures?.length) {
      add(base,null,'archive','error',joinInfo(describeError(a.lastError),'等待重试'));
    } else if (a.discoveredAt && !a.lastError) {
      add(base,a.discoveredAt,'archive','pending','已发现新书签');
    }
  }
  for (const job of jobs) {
    // Earlier Clipper versions only saved the time the archived file was enqueued.
    if (job.source==='clip' && !clips.has(job.id)) {
      add(job,job.createdAt,'archive','success','原文已保存 · 按加入翻译队列时间显示');
    }
    const type=job.summaryOnly?'summary':'translate';
    const base={id:job.id,source:job.source,title:job.translatedTitle||job.title};
    const attempts=(job.failures||[]).filter(f=>!['tags','figure'].includes(f.phase));
    const details=attempts.map(f=>joinInfo(timestamp(f.time),reason(f)));
    if (job.done) {
      const total=elapsed(job.createdAt,job.completedAt);
      const ms=duration(job.processingMs);
      const timing=ms?'本轮耗时 '+ms:total?'入队至完成 '+total:'';
      const switched=attempts.some(f=>f.model && job.model && f.model!==job.model);
      const outcome=switched?'切换模型后完成':attempts.length?'重试后完成':'';
      add(base,job.completedAt,type,'success',joinInfo(job.model||'模型未记录',timing,outcome),
        [...(job.title!==base.title?['原文 · '+job.title]:[]),...details]);
    } else if (job.activeAt || !job.lastError) {
      add(base,job.activeAt||job.createdAt,type,'pending',job.activeAt?'正在处理':'等待处理');
    }
    if (!job.done && job.lastError && !attempts.some(f=>f.error===job.lastError)) {
      add(base,job.failedAt,type,'error',joinInfo(describeError(job.lastError),'等待重试'));
    }
    for (const f of job.failures||[]) {
      if (f.phase==='figure' && reported.has(job.id)) continue;
      const stage=f.phase==='figure'?'figure':f.phase==='tags'?'tags':f.phase==='summary'?'summary':type;
      const recovered=job.done && !['tags','figure'].includes(f.phase);
      add(base,f.time,stage,'error',reason(f),recovered?[joinInfo('后续已完成',job.model,timestamp(job.completedAt))]:[]);
    }
  }
  for (const f of figures) {
    const job=articles.get(f.id);
    const base={id:f.id,source:job?.source || (/^[a-f0-9]{20}$/.test(f.id)?'clip':'x'),title:job?.translatedTitle||f.title};
    const failed=f.details.filter(d=>d.error).length;
    const saved=f.details.filter(d=>d.drawn>0).length;
    const drawn=f.details.reduce((n,d)=>n+(d.drawn||0),0);
    add(base,f.time,'figure',failed?'error':'success',
      joinInfo(f.model,'已生成 '+saved+' / '+f.details.length+' 张译图','绘制 '+drawn+' 处',failed && failed+' 张异常'),
      f.details.map(figureLine));
  }
  for (const entry of sync) {
    const problems=[entry.error,...entry.jobErrors].filter(Boolean);
    const info=joinInfo('累计归档 '+entry.completed,entry.known!=null?'已知书签 '+entry.known:'',
      entry.pending!=null?'待处理 '+entry.pending:'',...problems);
    add({title:'书签同步检查'},entry.time,'sync',problems.length?'error':'success',info);
  }
  if (clipper?.directoryError) {
    add({title:'剪藏目录检查',source:'clip'},clipper.errorAt,'sync','error',describeError(clipper.directoryError));
  }
  const sorted=events.sort((a,b)=>(Date.parse(b.time)||0)-(Date.parse(a.time)||0));
  const rows=[];
  for (const event of sorted) {
    const prev=rows.at(-1);
    // Fold only uninterrupted checks with identical counters. Keep each timestamp.
    if (event.type==='sync' && event.status==='success' && prev?.type==='sync' &&
        prev.status==='success' && prev.source===event.source && prev.info===event.info) {
      prev.details.push(timestamp(event.time));
    } else rows.push(event);
  }
  return rows;
}

const types={archive:'归档',translate:'翻译与摘要',summary:'中文摘要',figure:'配图翻译',tags:'标签',sync:'同步检查'};
const statuses={success:'成功',error:'失败',pending:'处理中'};

export function renderRunLogs(data,nonce='') {
  const events=buildTimeline(data);
  const rows=events.map((e,i)=>{
    const key=[e.id,e.type,e.time,e.status,e.title].join('-');
    const title=/^\d+$/.test(e.id) && e.source==='x'
      ? '<a href="https://x.com/i/status/'+e.id+'" target="_blank" rel="noreferrer">'+escape(e.title)+'</a>'
      : escape(e.title);
    const detailLabel=e.type==='sync'?'另有 '+e.details.length+' 次相同检查':e.type==='figure'?'逐图结果':'查看详情';
    const details=e.details.length?'<details><summary>'+detailLabel+'</summary><ul>'+e.details.map(s=>'<li>'+escape(s)+'</li>').join('')+'</ul></details>':'';
    return `<article data-key="${escape(key)}" data-status="${e.status}" data-source="${e.source==='clip'?'clip':'x'}" data-type="${e.type}" ${i>=30?'hidden':''}>
      <time>${escape(timestamp(e.time))}</time>
      <div class="content"><div class="meta"><span class="badge ${e.status}">${statuses[e.status]}</span>${e.source==='clip'?'Web Clipper':'X 书签'}<span>·</span>${types[e.type]}</div>
      <h3>${title}</h3><div class="info">${escape(e.info)}</div>${details}</div></article>`;
  }).join('');
  const indicators=[
    data.configured===false?'X 未配置':'X 最近扫描 '+timestamp(data.lastScanAt||data.sync?.[0]?.time),
    data.clipper?.enabled?'剪藏最近检查 '+timestamp(data.clipper.lastScan):'剪藏未启用',
  ].map(escape).join('　');
  const notices=[data.syncUnavailable && '同步日志暂时无法读取',data.archiveUnavailable && '归档记录暂时无法读取'].filter(Boolean);
  return renderTimeline({nonce,rows,types,statuses,indicators,notices: notices.join(' · '),time:timestamp(new Date().toISOString()),running:data.running});
}
