import test from 'node:test';
import assert from 'node:assert/strict';
import { createRepos } from '../../src/container.js';
import { seed } from '../../src/seed.js';
import { loadConfig } from '../../src/config.js';
import { createMockClient, step } from '../../src/ai/mockClient.js';
import { discoverClients, filterLeads, sourcesOf, webFetchTool, fetchBetaOf, MAX_FETCHES, MAX_FETCH_TOKENS } from '../../src/services/clients/discovery.js';

const NOW = new Date('2026-12-01T10:00:00Z');

function world(env = {}, steps = [step.discovery({ results: [], leads: [] })]) {
  const repos = createRepos();
  seed(repos, { now: NOW });
  const config = loadConfig({ NODE_ENV: 'test', ...env });
  const ai = createMockClient({ steps });
  return { repos, config, ai, deps: { repos, config, ai, now: () => NOW } };
}

test('page reading is off by default: same two tools, no extra header, no extra prompt', async () => {
  const { deps, ai } = world();
  await discoverClients(deps, {});
  const req = ai.calls[0];
  assert.deepEqual(req.tools.map((t) => t.name), ['web_search', 'submit_leads']);
  assert.equal(req.headers, undefined);
  assert.doesNotMatch(req.system.map((b) => b.text).join('\n'), /Reading pages/);
});

test('with DISCOVERY_FETCH_TOOL set: web_fetch joins the tools, direct calls only, and the prompt says how to use it', async () => {
  const { deps, ai } = world({ DISCOVERY_FETCH_TOOL: 'web_fetch_20260209' });
  await discoverClients(deps, {});
  const req = ai.calls[0];
  assert.deepEqual(req.tools.map((t) => t.name), ['web_search', 'web_fetch', 'submit_leads']);
  assert.deepEqual(req.tools[1], { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: MAX_FETCHES, max_content_tokens: MAX_FETCH_TOKENS, allowed_callers: ['direct'] });
  assert.equal(req.headers, undefined);
  assert.match(req.system.map((b) => b.text).join('\n'), /Reading pages/);
  assert.match(req.system.map((b) => b.text).join('\n'), /Never guess one/);
});

test('the older fetch version gets its beta header automatically and no allowed_callers; DISCOVERY_FETCH_BETA overrides', async () => {
  assert.deepEqual(webFetchTool('web_fetch_20250910'), { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: MAX_FETCHES, max_content_tokens: MAX_FETCH_TOKENS });
  const a = world({ DISCOVERY_FETCH_TOOL: 'web_fetch_20250910' });
  await discoverClients(a.deps, {});
  assert.deepEqual(a.ai.calls[0].headers, { 'anthropic-beta': 'web-fetch-2025-09-10' });
  const b = world({ DISCOVERY_FETCH_TOOL: 'web_fetch_20260209', DISCOVERY_FETCH_BETA: 'some-beta-2026-01-01' });
  await discoverClients(b.deps, {});
  assert.deepEqual(b.ai.calls[0].headers, { 'anthropic-beta': 'some-beta-2026-01-01' });
  assert.equal(fetchBetaOf({}), undefined);
});

test('a page Claude opened counts as a source; a failed fetch adds nothing', () => {
  const content = [
    { type: 'web_fetch_tool_result', content: { type: 'web_fetch_result', url: 'https://www.brightway-facilities.example/contact?utm=1', content: {} } },
    { type: 'web_fetch_tool_result', content: { type: 'web_fetch_tool_error', error_code: 'url_not_accessible' } },
  ];
  assert.deepEqual([...sourcesOf(content)], ['brightway-facilities.example/contact']);
});

test('a contact read from the organisation\'s own fetched contact page is kept', () => {
  const allowed = sourcesOf([{ type: 'web_fetch_tool_result', content: { type: 'web_fetch_result', url: 'https://brightway-facilities.example/contact' } }]);
  const item = {
    organisation: 'Brightway Facilities', type: 'facilities management company', why_a_fit: 'Runs office parks that host team events.',
    source_url: 'https://brightway-facilities.example/contact', public_contact: 'hello@brightway-facilities.example',
  };
  const { kept, dropped } = filterLeads([item], allowed, []);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].email, 'hello@brightway-facilities.example');
  assert.deepEqual(dropped, {});
});

test('a fetched page that Claude was never given still cannot be cited: the source must be in this run\'s results', () => {
  const item = {
    organisation: 'Brightway Facilities', type: 'facilities management company', why_a_fit: 'Runs office parks that host team events.',
    source_url: 'https://brightway-facilities.example/contact', public_contact: null,
  };
  assert.deepEqual(filterLeads([item], new Set(), []).dropped, { source_not_in_results: 1 });
});

test('config: DISCOVERY_FETCH_TOOL must look like a tool version name; empty means off', () => {
  assert.equal(loadConfig({ NODE_ENV: 'test', DISCOVERY_FETCH_TOOL: '' }).ai.discoveryFetchTool, undefined);
  assert.equal(loadConfig({ NODE_ENV: 'test', DISCOVERY_FETCH_TOOL: 'web_fetch_20260209' }).ai.discoveryFetchTool, 'web_fetch_20260209');
  assert.throws(() => loadConfig({ NODE_ENV: 'test', DISCOVERY_FETCH_TOOL: 'rm -rf /' }), /DISCOVERY_FETCH_TOOL/);
  assert.throws(() => loadConfig({ NODE_ENV: 'test', DISCOVERY_FETCH_BETA: 'Bad Header!' }), /DISCOVERY_FETCH_BETA/);
});
