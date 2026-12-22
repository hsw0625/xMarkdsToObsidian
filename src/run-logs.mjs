import { open } from 'node:fs/promises';
import { join } from 'node:path';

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
      if (!Number.isFinite(Date.parse(entry?.time)) || !Number.isInteger(entry?.completed)) continue;
      records.push({
        time: entry.time,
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

export function renderRunLogs({ failures, sync, syncUnavailable }) {
  const translations = failures.map(job => {
    const title = /^\d+$/.test(job.id)
      ? `<a href="https://x.com/i/status/${job.id}" target="_blank" rel="noreferrer">${escape(job.title)}</a>`
      : escape(job.title);
    const attempts = job.failures.map(failure => {
      const stage = failure.phase === 'tags' ? '原文标签未写入，译文已保存' : failure.phase === 'figure' ? '配图翻译，已保留对应原图' : failure.phase === 'summary' ? '摘要' :
        Number.isInteger(failure.batch) ? `翻译第 ${failure.batch} 批` : '';
      const line = [failure.model, stage, describeError(failure.error, failure.reason)].filter(Boolean).join(' · ');
      return `<li>${escape(line)}${failure.time ? ` <small>${escape(timestamp(failure.time))}</small>` : ''}</li>`;
    }).join('');
    const outcome = job.done
      ? job.model ? `已完成 · 最终模型 ${job.model}` : '已完成'
      : job.lastError ? `等待重试 · ${describeError(job.lastError)}` : '处理中';
    return `<article><h3>${title}</h3><p>${escape(job.timeLabel)} ${escape(timestamp(job.time))} · ${escape(outcome)}</p>
${attempts ? `<ul>${attempts}</ul>` : ''}</article>`;
  }).join('');

  const scans = sync.map(entry => {
    const problems = [entry.error, ...entry.jobErrors].filter(Boolean).join(' · ');
    return `<li>${escape(timestamp(entry.time))} · 已转存 ${entry.completed}${entry.known === null ? '' : ` · 已知书签 ${entry.known}`}${entry.pending === null ? '' : ` · 待处理 ${entry.pending}`}
${problems ? ` · <span class="error">${escape(problems)}</span>` : ''}</li>`;
  }).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>运行日志</title>
<style>
body{font:16px/1.65 system-ui;max-width:900px;margin:40px auto;padding:0 24px;color:#172b36;background:#f7faf9}
a{color:#12664f}nav a{margin-right:16px}section{background:white;padding:20px;margin:20px 0;border:1px solid #dce7e2;border-radius:12px}
h3,p{margin:6px 0}article{padding:12px 0;overflow-wrap:anywhere}article+article{border-top:1px solid #dce7e2}
ul{padding-left:22px}small{color:#50655c}.error,article li{color:#90421c}
</style>
<h1>运行日志</h1><nav><a href="/">返回后台</a><a href="/logs">刷新日志</a></nav>
<section><h2>最近翻译与摘要失败</h2>${translations || '<p>暂无失败记录。</p>'}</section>
<section><h2>最近同步记录</h2>${syncUnavailable ? '<p>同步日志暂时无法读取。</p>' : scans ? `<ul>${scans}</ul>` : '<p>暂无同步日志。</p>'}</section></html>`;
}
