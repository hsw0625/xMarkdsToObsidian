import { orderedProviders } from './llm.mjs';
const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function translationUI(info,csrf) {
  const config=info.translation||{providers:[],enabled:false};
  const ordered=orderedProviders(config);
  const displayOrder=ordered.length?ordered:config.providers;
  const hidden=`<input type="hidden" name="csrf" value="${csrf}">`;
  const form=(action,body,{confirm}={})=>`<form method="post" action="/llm/${action}" autocomplete="off"${confirm?` data-confirm="${esc(confirm)}"`:''}>${hidden}${body}<p role="alert" aria-live="polite"></p></form>`;
  const providerId=p=>`<input type="hidden" name="id" value="${esc(p.id)}">`;
  const modelRow=(p,i)=>{
    const label=`${p.name} · ${p.model}`;
    const moves=['up','down'].map(direction=>{
      const disabled=direction==='up'?i===0:i===displayOrder.length-1;
      return form('move',`${providerId(p)}<input type="hidden" name="direction" value="${direction}"><button ${disabled?'disabled':''}>${direction==='up'?'上移':'下移'}</button>`);
    }).join('');
    const remove=form('delete',`${providerId(p)}<button class="danger" aria-label="${esc(`删除模型 ${label}`)}">删除模型</button>`,{
      confirm:`删除「${label}」的本地配置和密钥？${displayOrder.length===1?'这是最后一个模型，删除后将暂停自动摘要与翻译。':''}${info.running?'正在处理的一轮会继续使用原配置。':''}`,
    });
    const editorId=`provider-editor-${i}`;
    return `<div class="provider-row"><strong>${i+1}. ${esc(label)}</strong>
    <div class="provider-actions">${moves}
      <button type="button" class="edit-provider" aria-controls="${editorId}" aria-expanded="false">编辑配置</button>
      ${remove}
    </div>
    <div id="${editorId}" hidden>${form('provider',fields(p))}
    <div class="actions">${form('test',`${providerId(p)}<button>测试连接（一次短请求）</button>`)}</div>
    </div></div>`;
  };
  const select=(name,values,current)=>`<select name="${name}">${values.map(([value,label])=>`<option value="${esc(value)}" ${value===current?'selected':''}>${esc(label)}</option>`).join('')}</select>`;
  const fields=(p={})=>`<input type="hidden" name="id" value="${esc(p.id)}"><div class="fields">
    <label>配置名称<input name="name" required maxlength="100" value="${esc(p.name)}" placeholder="例如：日常翻译"></label>
    <label>接口类型${select('type',[['openai','OpenAI 兼容'],['anthropic','Claude / Anthropic'],['gemini','Gemini']],p.type||'openai')}</label>
    <label class="wide">Base URL<input name="baseURL" type="url" required value="${esc(p.baseURL)}" placeholder="https://api.example.com/v1"></label>
    <label>模型 ID<input name="model" required value="${esc(p.model)}" placeholder="填写服务商提供的模型 ID"></label>
    <label>API Key ${p.hasKey?'（已保存；留空保留）':''}<input name="apiKey" type="password" autocomplete="new-password" placeholder="只在本机输入，不会回显"></label>
    <label>最大输出 tokens<input name="maxTokens" type="number" min="1024" max="65536" value="${esc(p.maxTokens||8192)}" required></label>
    <label>OpenAI 兼容接口的 token 参数${select('tokenParameter',[['max_tokens','max_tokens（多数兼容服务）'],['max_completion_tokens','max_completion_tokens（OpenAI 新模型）']],p.tokenParameter||'max_tokens')}</label>
    <label>reasoning_effort（OpenAI 兼容，可选）<input name="reasoningEffort" maxlength="32" pattern="[a-zA-Z0-9](?:[a-zA-Z0-9_]|-){0,31}" value="${esc(p.reasoningEffort)}" placeholder="例如 low，留空使用接口默认值"></label>
    ${p.id?'<label class="wide"><input type="checkbox" name="clearKey"> 清除已保存的密钥（仅本机免密服务可用）</label>':''}
    </div><button type="submit">${p.id?'保存修改':'添加服务'}</button>`;
  return `<section><h2>中文翻译</h2><p>保存原文后，另存中文译文，附原文链接与可展开的原文对照。中文原文直接添加摘要，其他语言翻译时同步生成摘要。自动提取 3～5 个主题标签，保留已有标签，原文和译文共用主题标签。</p>
  <p>${config.enabled?'已启用':'未启用'} · 待处理 ${config.pending||0} · 已完成 ${config.completed||0} · 重试中 ${config.retrying||0}</p>
  ${(config.errors||[]).length?`<p class="error">${esc(config.errors.join(' · '))}</p>`:''}
  ${form('settings',`<label>首选服务<select name="activeProvider"><option value="">请选择</option>${config.providers.map(p=>`<option value="${esc(p.id)}" ${p.id===config.activeProvider?'selected':''}>${esc(p.name)} · ${esc(p.model)}</option>`).join('')}</select></label><p><label><input name="enabled" type="checkbox" ${config.enabled?'checked':''}> 启用自动摘要与翻译（失败时依次发送给后续服务，按各服务规则计费）</label></p>
  <label>英文配图翻译（实验性 · macOS）${select('figureProvider',[['','关闭，沿用原图'],...config.providers.map(p=>[p.id,p.name+' · '+p.model])],config.figureProvider||'')}</label>
  <label>配图保留的英文专有名词<input name="figureTerms" maxlength="1000" value="${esc(config.figureTerms)}" placeholder="例如 OpenAI, Claude Code, Apple"></label>
  <p><small>用逗号分隔。自动保留专名和缩写，可补充容易误译的词。仅处理新生成译文中的本地配图。Mac 本机识别文字，只将识别出的文字和保留词交给所选模型，可能额外计费。复杂背景、排版不合适或处理失败时保留原图或原标注。</small></p>
  <button>保存翻译设置</button>`)}
  <p>尝试顺序：${orderedProviders(config).map(p=>esc(p.name)+' · '+esc(p.model)).join(' → ') || '请选择首选服务'}</p>
  <div class="actions">${form('backfill','<button>翻译当前目录已有笔记</button><small>补充非中文笔记翻译及中文笔记摘要，不抓取历史书签，不覆盖已有译文。</small>')}${form('retry','<button>立即重试待翻译任务</button>')}</div>
  <p>调整调用顺序（立即保存）：排在第一位的模型为首选，其余模型依次作为备用。后台运行时也可保存；已开始的翻译批次保持原顺序。</p>
  ${displayOrder.map(modelRow).join('')}
  <details><summary>添加翻译服务</summary>${form('provider',fields())}</details>
  <p><small>Base URL 包含版本路径，不填具体操作：OpenAI 兼容一般为 /v1；Claude 为 https://api.anthropic.com/v1；Gemini 为 https://generativelanguage.googleapis.com/v1beta。本机服务可使用 http://127.0.0.1:端口/v1 并留空密钥。模型需支持文本对话和 JSON 输出。</small></p>
  <small>先尝试首选服务，再按保存的顺序尝试其余配置；成功即停止，全部失败后保留原文并稍后重试。各模型的分段缓存独立保存，译文不混用。连接测试仅测试对应配置。密钥仅存本机 .local/llm.json，权限 0600；不会显示在页面、状态或日志中。</small></section>`;
}
