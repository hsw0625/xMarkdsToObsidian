// The initial HTML is usable without JavaScript. Refresh only the data sections,
// leaving filters, expanded details and the reader's scroll position intact.
function logControls() {
  const byId = id => document.getElementById(id);
  const selects = ['source','status','type'].map(byId);
  const query = byId('search'), refresh = byId('refresh'), auto = byId('auto');
  const limit = 30;
  let visible = limit, fetching = false;
  const rows = () => [...byId('feed').querySelectorAll('article')];
  function filter() {
    const text = query.value.trim().toLowerCase();
    let found = 0;
    for (const row of rows()) {
      const match = selects.every(el=>!el.value || row.dataset[el.id]===el.value) &&
        (!text || row.textContent.toLowerCase().includes(text));
      row.hidden = !match || ++found>visible;
    }
    byId('count').textContent = '共 '+found+' 条';
    byId('more').hidden = found<=visible;
    byId('empty').hidden = found!==0;
  }
  function resetPage() { visible=limit; filter(); }
  for (const control of selects) control.addEventListener('change',resetPage);
  query.addEventListener('input',resetPage);
  byId('clear').onclick=()=>{
    for (const control of [...selects,query]) control.value='';
    resetPage();
  };
  byId('more').onclick=()=>{visible+=limit;filter();};
  if (location.hash==='#figures') byId('type').value='figure';
  filter();

  async function reload() {
    if (fetching) return;
    fetching=true;
    refresh.disabled=true;
    try {
      const response=await fetch('/logs',{cache:'no-store',signal:AbortSignal.timeout(12000)});
      if (!response.ok) throw Error();
      const doc=new DOMParser().parseFromString(await response.text(),'text/html');
      const feed=doc.getElementById('feed'), state=doc.getElementById('overview');
      if (!feed || !state) throw Error();
      const old=rows();
      const anchor=window.scrollY>120 && old.find(row=>!row.hidden && row.getBoundingClientRect().bottom>0);
      const offset=anchor && anchor.getBoundingClientRect().top;
      const opened=new Set(old.filter(row=>row.querySelector('details[open]')).map(row=>row.dataset.key));
      byId('overview').replaceChildren(...state.childNodes);
      byId('feed').replaceChildren(...feed.childNodes);
      for (const row of rows()) {
        if (opened.has(row.dataset.key)) row.querySelector('details')?.setAttribute('open','');
      }
      filter();
      if (anchor) {
        const current=rows().find(row=>!row.hidden && row.dataset.key===anchor.dataset.key);
        if (current) window.scrollBy(0,current.getBoundingClientRect().top-offset);
      }
      byId('warning').hidden=true;
    } catch {
      byId('warning').hidden=false;
    } finally {
      refresh.disabled=false;
      fetching=false;
    }
  }
  refresh.onclick=reload;
  const tick=()=>{if(auto.checked && !document.hidden) return reload();};
  auto.onchange=tick;
  document.addEventListener('visibilitychange',tick);
  setInterval(tick,15000);
}

export function renderTimeline({nonce,rows,types,statuses,indicators,notices,time,running}) {
  const select=(id,label,options)=>`<select id="${id}" aria-label="${label}"><option value="">全部${label}</option>${Object.entries(options).map(([key,name])=>'<option value="'+key+'">'+name+'</option>').join('')}</select>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>运行日志 · X → Obsidian</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f4f7f8;color:#172f38;font:15px/1.6 system-ui,-apple-system,sans-serif}
main{max-width:1030px;margin:0 auto;padding:32px 24px 80px}
a{color:#116b5d;text-decoration:none}a:hover{text-decoration:underline}
header,.tools,.filters,.bar,.meta,#overview>div{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
header,.bar{justify-content:space-between}
h1{font-size:28px;margin:10px 0}h3{font-size:16px;font-weight:600;line-height:1.5;margin:5px 0}
button,select,input{font:inherit;color:inherit;border:1px solid #cdd9dc;border-radius:8px;padding:8px 12px;background:white;min-height:40px}
button,select,summary,label{cursor:pointer}
button:hover,select:hover{border-color:#16806c}
button:disabled{opacity:.5}#refresh{color:white;background:#126959;border-color:#126959}
input[type=checkbox]{min-height:auto;accent-color:#126959;vertical-align:middle}
:focus-visible{outline:3px solid #55b8a4;outline-offset:2px}
#overview,.tools,.info,time,.bar{color:#506873;font-size:14px}
#overview{font-variant-numeric:tabular-nums}
#overview b{color:#146554;font-weight:600}
.filters{margin:22px 0 16px}
#search{flex:1;min-width:170px}
#clear{border-color:transparent;background:none;color:#126959}
.bar{margin-bottom:10px}
#feed{background:white;border:1px solid #dce5e7;border-radius:14px;overflow:hidden}
article{display:grid;grid-template-columns:175px 1fr;gap:18px;padding:19px 24px;border-bottom:1px solid #e6edef}
article:last-child{border:0}
article:hover{background:#fbfdfd}
[hidden],#feed:empty{display:none!important}
.content{min-width:0;overflow-wrap:anywhere}
time{font-variant-numeric:tabular-nums;line-height:24px}
.meta{font-size:13px;color:#4e6871;gap:8px}
.badge{padding:2px 9px;border-radius:6px;font-weight:600}
.success{background:#e2f5ec;color:#176244}
.error{color:#ac3d24}.badge.error{background:#ffede7}
.pending{background:#fff3d2;color:#825400}
details{font-size:14px;margin-top:7px}summary{color:#116b5d;width:fit-content}
ul{margin:8px 0 0;background:#f5f8f9;border-radius:8px;padding:12px 16px 12px 30px}
li+li{margin-top:7px}
#more{display:block;margin:20px auto}#empty{padding:36px;text-align:center;color:#506873}
@media(max-width:720px){main{padding:20px 14px}article{display:block;padding:15px 16px}time{display:block;margin-bottom:6px}header{gap:0}.filters{gap:6px}#search{flex-basis:75%}select{flex:1;padding:7px 4px;font-size:14px}.tools{margin-bottom:12px}}
</style></head>
<body><main>
<a href="/">← 返回后台</a>
<header><h1>运行日志</h1><div class="tools"><label><input id="auto" type="checkbox" checked> 每 15 秒自动刷新</label><button id="refresh">立即刷新</button></div></header>
<div id="overview"><div><b>${running?'后台处理中':'后台空闲'}</b><span>页面更新于 ${time}</span></div><div>${indicators}</div>${notices?'<div class="error">'+notices+'</div>':''}</div>
<p hidden class="error" role="alert" id="warning">刷新失败，仍显示上一次的记录。请检查后台连接。</p>
<div class="filters">${select('source','来源',{x:'X 书签',clip:'Web Clipper'})}${select('status','结果',statuses)}${select('type','类型',types)}
<input type="search" id="search" placeholder="搜索标题、模型或错误码" aria-label="搜索日志"><button id="clear">重置</button></div>
<div class="bar"><span>最新在前 · 连续相同的同步检查已合并</span><span id="count" aria-live="polite"></span></div>
<section id="feed" aria-label="运行记录">${rows}</section><div id="empty" hidden>没有匹配的记录</div><button id="more" hidden>显示更多</button>
</main><script nonce="${nonce}">(${logControls.toString()})();</script></body></html>`;
}
