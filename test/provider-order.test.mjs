import test from 'node:test';
import assert from 'node:assert/strict';
import {moveProvider,orderedProviders} from '../src/llm.mjs';
import {translationUI} from '../src/translation-ui.mjs';

test('moving uses actual fallback order, changes preferred model and preserves credentials',()=>{
  const config={enabled:true,activeProvider:'c',providers:['a','b','c'].map(id=>({id,name:id,apiKey:'private-'+id}))};
  moveProvider(config,'c','down');assert.deepEqual(orderedProviders(config).map(p=>p.id),['a','c','b']);
  moveProvider(config,'b','up');assert.deepEqual(orderedProviders(config).map(p=>p.id),['a','b','c']);
  moveProvider(config,'b','up');assert.equal(config.activeProvider,'b');
  const saved=JSON.stringify(config);moveProvider(config,'b','up');assert.equal(JSON.stringify(config),saved);
  assert.throws(()=>moveProvider(config,'unknown','up'),/NOT_FOUND/);
  assert.throws(()=>moveProvider(config,'a','sideways'),/INVALID_DIRECTION/);
  assert.equal(JSON.stringify(config),saved);
  assert.equal(config.providers.find(p=>p.id==='a').apiKey,'private-a');
  const html=translationUI({translation:config},'token');assert.match(html,/action="\/llm\/move"/);assert.doesNotMatch(html,/private-/);
});
