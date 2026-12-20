import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { download } from './io.mjs';
import { extract } from './extract.mjs';
import { archive } from './archive.mjs';
import { findNote } from './note-files.mjs';
import { authenticatedGET } from './x-source.mjs';

export function createWorker(config, {
  getRequest = () => null,
  fetchPublic = download,
  fetchSession = authenticatedGET,
  rawDir = resolve('output/raw'),
} = {}) {
  return async job => {
    if (!/^\d+$/.test(job.id)) throw new Error('INVALID_JOB_ID');
    const notes = resolve(config.vault, config.notes);
    if (!notes.startsWith(resolve(config.vault) + sep)) throw new Error('INVALID_DESTINATION');
    const existing=await findNote(notes,job.id);
    if(existing)return {status:'skipped-existing',notePath:existing.path};
    let html = (await fetchPublic(job.url)).bytes.toString('utf8');
    let item;
    try {
      item = extract(html, job.url);
    } catch (error) {
      const url = new URL(job.url);
      if (url.origin !== 'https://x.com' || url.username || url.password ||
          !/^X_(POST_NOT_FOUND|BODY_MISSING|TRUNCATED)\b/.test(error.message)) throw error;
      const headers = getRequest()?.headers;
      if (!headers?.cookie) throw error;

      // X may return an app shell to anonymous readers. Reuse the same
      // account's X cookie for the article page, without the GraphQL headers.
      const webHeaders = { accept: 'text/html', cookie: headers.cookie };
      if (headers['user-agent']) webHeaders['user-agent'] = headers['user-agent'];
      const response = await fetchSession(url.href, webHeaders);
      if ([401,403].includes(response.status)) throw new Error('X_CONTENT_AUTH_REQUIRED');
      if (response.status !== 200) throw new Error(`X_CONTENT_HTTP_${response.status}`);
      html = response.text;
      item = extract(html, job.url);
    }
    if (item.id !== job.id) throw new Error('POST_ID_MISMATCH');
    await mkdir(rawDir, { recursive: true });
    await writeFile(join(rawDir, `${job.id}.html`), html);
    return archive(item, { ...config, requireAllImages: true });
  };
}
