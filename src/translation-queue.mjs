import { readFile, readdir, writeFile, rename, rm } from 'node:fs/promises';
import { resolve, join, basename, dirname, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { atomicJSON, readJSON } from './state.mjs';
import { findNote, noteId, originalLinks, publishNamedNote, readIdentifiedNote } from './note-files.mjs';
import { translateMarkdown } from './translate-markdown.mjs';
import { translateFigures, saveFigureReport } from './figures.mjs';
import { clipLinks, relativeLink } from './clipper-media.mjs';
import { safeError } from './sync.mjs';
import { orderedProviders, summarizeMarkdown, withSummaryBlock } from './llm.mjs';
import { mergeTags, tagVocabulary, topicTags, updateNoteTopics } from './tags.mjs';

export function parseNote(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) throw new Error('TRANSLATION_INVALID_NOTE');
  const metadata = YAML.parse(match[1]);
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('TRANSLATION_INVALID_NOTE');
  return { metadata, body: match[2] };
}
export async function createTranslationQueue({ stateDir, vault, notes, attachments, getConfig, translate = translateMarkdown, summarize = summarizeMarkdown, convertFigure, now = () => Date.now() }) {
  const statePath = join(stateDir, 'translation-state.json');
  const directory = resolve(vault, notes);
  if (!directory.startsWith(resolve(vault) + sep)) throw new Error('INVALID_DESTINATION');
  const state = await readJSON(statePath, { version: 1, destination: directory, jobs: {} });
  if (state.version !== 1 || !state.jobs || state.destination !== directory) throw new Error('TRANSLATION_STATE_INVALID');
  for(const job of Object.values(state.jobs)) job.directory??=state.destination;
  const save = () => atomicJSON(statePath,state);
  const enqueue = async (notePath, originalFolder=notes) => {
    const file = basename(notePath);
    const originalDirectory=resolve(vault,originalFolder);
    if (!originalDirectory.startsWith(resolve(vault)+sep) || !file.endsWith('.md') || resolve(notePath) !== join(originalDirectory,file)) throw new Error('TRANSLATION_INVALID_PATH');
    const snapshot = await readFile(notePath,'utf8');
    let parsed;try{parsed=parseNote(snapshot);}catch{return false;}
    const { metadata, body } = parsed, id=noteId(metadata);
    const clip=metadata.content_type==='web-clip' && metadata.archive_id===id && /^[a-f0-9]{20}$/.test(id);
    if(!id||(!clip&&!/^\d+$/.test(id))||metadata.translation_status==='completed') return false;
    if(!clip&&originalDirectory!==directory)throw new Error('TRANSLATION_INVALID_PATH');
    if (Object.values(state.jobs).some(job=>job.id===id&&job.directory===directory)) return false;
    const summaryOnly = metadata.original_language === 'zh' && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(body);
    if(summaryOnly && metadata.summary_status==='completed')return false;
    const key=createHash('sha256').update(JSON.stringify([directory,id])).digest('hex');
    state.jobs[key] = { id, directory, originalPath:resolve(notePath), ...(clip?{clipVault:resolve(vault)}:{}), status: 'pending', summaryOnly, snapshot, attempts: 0, nextAttemptAt: 0, cache: {}, createdAt: new Date(now()).toISOString() };
    await save(); return true;
  };
  // Legacy jobs only recorded the model in the published note. Resolve it
  // once per service lifetime, never send snapshots or model replies to the UI.
  const legacyModels = new Map();
  let active = null;
  async function history(onlyFailures) {
    const failures = j => j.recentProviderFailures || j.providerErrors || [];
    const time = j => j.completedAt || j.failedAt || failures(j).at(-1)?.time || j.createdAt || '';
    const jobs = Object.values(state.jobs)
      .filter(j => !onlyFailures || failures(j).length || j.lastError)
      .sort((a,b)=>time(b).localeCompare(time(a))).slice(0,onlyFailures?20:200);
    const entries=[];
    for (const j of jobs) {
      let model = j.completedModel;
      if (!model && j.status==='done' && j.notePath) {
        if (!legacyModels.has(j.notePath)) {
          const note = await readIdentifiedNote(j.notePath).catch(()=>null);
          legacyModels.set(j.notePath,note?.id===j.id ? note.metadata.translation_model || note.metadata.summary_model : null);
        }
        model = legacyModels.get(j.notePath);
      }
      entries.push({
        id:j.id, source:j.clipVault?'clip':'x', title:basename(j.originalPath||j.id,'.md'),
        translatedTitle:j.notePath && basename(j.notePath,'.md').replace(/\.zh-CN$/,''),
        createdAt:j.createdAt, completedAt:j.completedAt, failedAt:j.failedAt,
        activeAt:active?.job===j ? active.time : null, processingMs:j.processingMs,
        done:j.status==='done', model, summaryOnly:j.summaryOnly, lastError:j.lastError, failures:failures(j),
      });
    }
    return entries;
  }
  return {
    enqueue,
    summary() { const jobs = Object.values(state.jobs); return { pending: jobs.filter(x=>x.status==='pending').length, completed: jobs.filter(x=>x.status==='done').length, retrying: jobs.filter(x=>x.status==='pending'&&x.attempts).length, errors: [...new Set(jobs.filter(x=>x.status==='pending'&&x.lastError).map(x=>x.lastError))] }; },
    recentFailures: () => history(true),
    recentJobs: () => history(false),
    async backfill() {
      let count = 0; let files;
      try { files = await readdir(directory); } catch(e) { if(e.code==='ENOENT') return 0; throw e; }
      for (const file of files) if (file.endsWith('.md')) count += Number(await enqueue(join(directory,file)));
      return count;
    },
    async retry() { for (const job of Object.values(state.jobs)) if(job.status==='pending') job.nextAttemptAt = 0; await save(); },
    async run() {
      const config = getConfig();
      if (!config.enabled) return;
      const providers = orderedProviders(config);
      if (!providers.length) return;
      for (const job of Object.values(state.jobs).filter(j=>j.status==='pending'&&j.nextAttemptAt<=now()).slice(0,2)) {
        const started=now();
        active={job,time:new Date(started).toISOString()};
        try {
          const existing=job.summaryOnly ? null : await findNote(job.directory,job.id,{translated:true});
          if (existing) {
            job.notePath=existing.path;
          } else {
            const original=await findNote(job.clipVault?dirname(job.originalPath):job.directory,job.id);
            if(!original)throw new Error('ORIGINAL_NOTE_MISSING');
            if(job.summaryOnly && original.metadata.summary_status==='completed') {
              job.status='done';job.notePath=original.path;job.completedAt=new Date(now()).toISOString();job.lastError=null;delete job.snapshot;await save();continue;
            }
            job.originalPath=original.path;
            const links=originalLinks(original.path);
            const { metadata, body:sourceBody } = parseNote(job.snapshot);
            const from=dirname(original.path);
            const separate=job.clipVault && from!==job.directory;
            if(separate){
              links.markdown=relativeLink(job.directory,original.path);
              links.wiki='[['+relative(job.clipVault,original.path).split(sep).join('/').slice(0,-3)+']]';
            }
            const body=separate?clipLinks(sourceBody,from,job.directory):sourceBody;
            let translated, provider, topics = [];
            const vocabulary = await tagVocabulary([job.directory,from],body).catch(()=>[]);
            job.recentProviderFailures ??= (job.providerErrors || []).slice(-8);
            job.providerErrors = [];
            job.providerCaches ??= {};
            for (const candidate of providers) {
              const identity = [candidate.id,candidate.type,candidate.baseURL,candidate.model,candidate.maxTokens,body];
              const legacyFingerprint = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
              const effort = candidate.type === 'openai' && candidate.reasoningEffort;
              const requestSettings = [...identity,candidate.tokenParameter,'summary-v1'];
              if (effort) requestSettings.push(effort);
              const fingerprint = createHash('sha256').update(JSON.stringify(requestSettings)).digest('hex');
              // Retain pre-fallback checkpoints, then isolate each provider's batches.
              job.providerCaches[fingerprint] ??= !effort && job.fingerprint === legacyFingerprint ? (job.cache || {}) : {};
              const cache = job.providerCaches[fingerprint];
              const attemptStart=now();
              let stage = { phase: job.summaryOnly ? 'summary' : 'translation' };
              try {
                translated = job.summaryOnly ? withSummaryBlock(body,await summarize(body,candidate,{
                  tagVocabulary:vocabulary, onTags:tags=>{ cache.topics=tags; }
                })) : await translate(body,candidate,{ withSummary:true, tagVocabulary:vocabulary, cache, onStage: current=>{ stage=current; }, onBatch: async updated=>{
                  job.providerCaches[fingerprint] = updated;
                  try { await save(); } catch (cause) { throw new Error('TRANSLATION_CHECKPOINT_FAILED', { cause }); }
                } });
                topics = topicTags(cache.topics,vocabulary);
                provider = candidate;
                break;
              } catch (error) {
                // A local checkpoint failure must not trigger more paid model calls.
                if (error.message === 'TRANSLATION_CHECKPOINT_FAILED') throw error;
                const failure = {
                  providerId:candidate.id, model:candidate.model, error:safeError(error),
                  time:new Date(now()).toISOString(), ms:now()-attemptStart, ...stage,
                  reason: ['trailing_content','invalid_escape','unclosed_json'].includes(error.reason) ? error.reason : undefined,
                };
                job.providerErrors.push(failure);
                job.recentProviderFailures = [...job.recentProviderFailures, failure].slice(-8);
                await save();
              }
            }
            if (!provider) throw new Error(providers.length === 1 ? job.providerErrors[0].error : 'LLM_ALL_PROVIDERS_FAILED');
            if (topics.length) metadata.tags = mergeTags(metadata.tags,topics);
            if(job.summaryOnly) {
              if(await readFile(original.path,'utf8')!==job.snapshot)throw new Error('ORIGINAL_NOTE_CHANGED');
              const meta={...metadata,summary_status:'completed',summary_provider:provider.name,summary_model:provider.model};
              const tmp=original.path+'.summary.tmp';
              try {await writeFile(tmp,`---\n${YAML.stringify(meta)}---\n${translated}`);await rename(tmp,original.path);}finally{await rm(tmp,{force:true});}
              job.notePath=original.path;
            } else {
            const figureProvider = providers.find(p=>p.id===config.figureProvider);
            if (figureProvider && attachments && job.directory===directory) {
              try {
                const result = await translateFigures(translated, { vault, attachments, directory, id:job.id,
                  stateDir, provider:figureProvider, glossary:config.figureTerms, convert:convertFigure });
                translated = result.markdown;
                job.figures = result.stats;
                await saveFigureReport(stateDir,job.id,basename(original.path,'.md'),figureProvider.model,result.stats)
                  .catch(()=>console.error('FIGURE_REPORT_WRITE_FAILED'));
              } catch {
                job.figures = {error:'FIGURE_PROCESS_FAILED'};
              }
              if (job.figures.error) {
                const failure = { phase:'figure', model:figureProvider.model, error:job.figures.error, time:new Date(now()).toISOString() };
                job.recentProviderFailures = [...job.recentProviderFailures,failure].slice(-8);
              }
            }
            const title = translated.match(/^\s*# (.+)/)?.[1];
            const meta = { ...metadata, aliases: [...new Set([...(Array.isArray(metadata.aliases)?metadata.aliases:[]), ...(title?[title]:[])])],
              summary_status:'completed', language: 'zh-CN', translation_status: 'completed', translated_at: new Date(now()).toISOString(),
              translation_provider: provider.name, translation_model: provider.model, original_note: links.wiki };
            const content = `---\n${YAML.stringify(meta)}---\n\n> 中文译文 · [查看原文](${links.markdown}) · AI 翻译，请结合原文核对。\n\n${translated.trim()}\n\n> [!quote]- 展开原文对照\n> !${links.wiki}\n`;
            const published=await publishNamedNote(job.directory,title||metadata.aliases?.[0]||job.id,job.id,content,{translated:true});
            job.notePath=published.notePath;
            if (topics.length) {
              try { await updateNoteTopics(original.path, job.snapshot, topics); }
              catch (error) {
                // Never overwrite a user's edits or retry paid translation over a tag write.
                job.recentProviderFailures.push({phase:'tags',model:provider.model,error:safeError(error),time:new Date(now()).toISOString()});
              }
            }
            }
            job.completedModel = provider.model;
          }
          job.processingMs=now()-started;
          job.status = 'done'; job.completedAt = new Date(now()).toISOString(); job.lastError = null; delete job.cache; delete job.fingerprint; delete job.providerCaches; delete job.snapshot;
        } catch(error) {
          job.attempts++; job.lastError = safeError(error);job.failedAt=new Date(now()).toISOString();
          job.nextAttemptAt = now() + Math.min(3600000,60000 * 2 ** Math.min(job.attempts-1,6));
        } finally { active=null; }
        await save();
      }
    },
  };
}
