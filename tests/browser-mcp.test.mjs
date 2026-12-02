import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { localBrowserUrl, browserMcpConfig, createBrowserTools, browserToolDefinitions } from '../server/local-agent/browser-mcp.mjs';

test('browser tools only target local development apps and exclude provider credentials from the browser process', () => {
  for (const url of ['http://localhost:5173/', 'https://127.0.0.1:8080/test', 'http://[::1]:3000']) assert.equal(localBrowserUrl(url), true);
  for (const url of ['https://example.com', 'http://192.168.1.10', 'http://169.254.169.254/', 'file:///secret', 'http://user:pass@localhost', 'http://localhost.example.com']) assert.equal(localBrowserUrl(url), false, url);
  const config = browserMcpConfig({ browserTools: true, runtime: 'windows' }, { workspace: 'C:/project', nodeBinary: 'node', browserScript: 'browser.mjs' });
  assert.equal(config.env.OPENAI_API_KEY, ''); assert.equal(config.env.OPENROUTER_API_KEY, '');
  assert.equal(config.env.SOWALIF_BROWSER_CHANNEL, 'msedge');
  assert.equal(browserMcpConfig({ browserTools: true, comparisonMode: 'analyze' }), null);
  assert.equal(browserToolDefinitions.length, 6);
});

test('real browser opens a fixture, interacts, captures a PNG and reports blocked external requests', { skip: process.env.SOWALIF_BROWSER_SMOKE !== '1' }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'sowalif-browser-test-'));
  const server = createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end('<!doctype html><title>Sowalif test</title><label>Name<input id="name"></label><button id="submit" onclick="document.querySelector(\'#result\').textContent=document.querySelector(\'#name\').value">Apply</button><p id="result"></p><img src="https://example.invalid/blocked.png"><script>console.log("browser test loaded")</script>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const tools = createBrowserTools({ workspace });
  t.after(async () => { await tools.close(); await new Promise(resolve => server.close(resolve)); const safe=relative(tmpdir(),workspace); assert.equal(isAbsolute(safe),false); assert.match(safe,/^sowalif-browser-test-[A-Za-z0-9]+$/); await rm(workspace,{recursive:true,force:true}); });
  await tools.call('browser_open', { url: `http://127.0.0.1:${server.address().port}/` });
  await tools.call('browser_fill', { selector: '#name', text: 'Sowalif verified' });
  await tools.call('browser_click', { selector: '#submit' });
  const snapshot=await tools.call('browser_snapshot', {});
  assert.match(JSON.stringify(snapshot), /Sowalif verified/);
  const screenshot=await tools.call('browser_screenshot', {});
  assert.ok(screenshot.content.some(item=>item.type==='image'));
  const text=JSON.parse(screenshot.content.find(item=>item.type==='text').text);
  const output=await readFile(join(workspace,text.path.replace(/^\/workspace\//,'').replace(/^outputs\//,'outputs/')));
  assert.equal(output.subarray(1,4).toString(),'PNG');
  const logs=await tools.call('browser_logs',{});assert.match(JSON.stringify(logs),/blocked-request/);
});
