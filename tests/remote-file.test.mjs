import assert from 'node:assert/strict';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import test from 'node:test';
import { WiroClient } from '../dist/client.js';
import { createMcpServer } from '../dist/server.js';
import {
  assertPublicHttpUrl,
  fetchPublicFile,
  isDisallowedIp,
} from '../dist/utils/remote-file.js';
import { downloadAttachments } from '../dist/utils/agent-targets.js';

// Addresses set aside for documentation: nobody's server answers there.
const REFUSED = ['203.0.113.7', '2001:db8::7'];

test('non-public addresses are refused, public ones are not', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:7f00:1']) {
    assert.equal(isDisallowedIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) {
    assert.equal(isDisallowedIp(ip), false, ip);
  }
});

test('only http(s) URLs pass, and IP-literal hosts must be public', () => {
  assert.doesNotThrow(() => assertPublicHttpUrl(new URL('https://example.com/a.png')));
  assert.doesNotThrow(() => assertPublicHttpUrl(new URL('http://8.8.8.8/a.png')));
  for (const url of ['file:///etc/hosts', 'ftp://example.com/a', 'data:text/plain,hi', 'http://127.0.0.1/', 'http://[::1]/', 'http://2130706433/']) {
    assert.throws(() => assertPublicHttpUrl(new URL(url)), undefined, url);
  }
});

test('a download from a loopback server is refused before any request', { concurrency: false }, async (t) => {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    res.end('local file');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  await assert.rejects(fetchPublicFile(`http://127.0.0.1:${port}/a.txt`), /not a public address/);
  await assert.rejects(fetchPublicFile(`http://localhost:${port}/a.txt`), /not a public address/);
  assert.equal(hits, 0);
});

test('uploadFile refuses a non-public URL without calling the Wiro API', { concurrency: false }, async () => {
  const originalFetch = globalThis.fetch;
  let apiCalls = 0;
  globalThis.fetch = async () => {
    apiCalls++;
    return new Response('{}');
  };
  try {
    const client = new WiroClient('test-key');
    await assert.rejects(client.uploadFile('http://127.0.0.1:9/a.png'), /not a public address/);
    await assert.rejects(client.uploadFile('file:///etc/hosts'), /Only http\(s\) URLs/);
    assert.equal(apiCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadFile refuses a .zip archive without calling the Wiro API', { concurrency: false }, async () => {
  const originalGet = https.get;
  const originalFetch = globalThis.fetch;
  // The download answers with the type in the path, so each case needs no server.
  https.get = (url, _options, callback) => {
    const type = decodeURIComponent(new URL(url).pathname.split('/')[1]);
    const response = Readable.from([Buffer.from('PK\u0003\u0004 test bytes')]);
    response.statusCode = 200;
    response.headers = { 'content-type': type };
    const request = new EventEmitter();
    process.nextTick(() => callback(response));
    return request;
  };
  const apiCalls = [];
  globalThis.fetch = async url => {
    apiCalls.push(String(url));
    return new Response(JSON.stringify({ result: true, errors: [], list: [{ id: 'enc-id', name: 'a.png', contenttype: 'image/png', size: '20', url: 'https://cdn.example/k/a.png' }] }));
  };
  try {
    const client = new WiroClient('test-key', undefined, 'https://api.example/v1');
    for (const type of ['application/zip', 'application/zip; charset=binary', 'Application/X-Zip-Compressed', 'application/x-zip']) {
      await assert.rejects(
        client.uploadFile(`https://files.example.com/${encodeURIComponent(type)}/archive.zip`),
        /A \.zip archive cannot be uploaded as one file\. Pass the archive's public URL to the model directly, or upload its files one at a time\./,
        type,
      );
    }
    assert.deepEqual(apiCalls, []);

    // Other types are uploaded as before; Wiro answers for them.
    for (const type of ['image/png', 'application/octet-stream']) {
      const upload = await client.uploadFile(`https://files.example.com/${encodeURIComponent(type)}/a.png`);
      assert.equal(upload.result, true, type);
    }
    assert.deepEqual(apiCalls, ['https://api.example/v1/File/Upload', 'https://api.example/v1/File/Upload']);
  } finally {
    https.get = originalGet;
    globalThis.fetch = originalFetch;
  }
});

test('refusedAddresses keeps a download off an address, in every spelling, through a name and after a redirect', { concurrency: false }, async (t) => {
  const requested = [];
  const answer = (url, options, callback) => {
    requested.push(new URL(url).hostname);
    const request = new EventEmitter();
    // As the socket does: a name is looked up first, an address is not.
    const go = (error) => {
      if (error) return void request.emit('error', error);
      const response = Readable.from([Buffer.from('bytes')]);
      const location = /^redirects\./.test(new URL(url).hostname) ? 'http://203.0.113.7/a.png' : undefined;
      response.statusCode = location ? 302 : 200;
      response.headers = { 'content-type': 'image/png', ...(location ? { location } : {}) };
      callback(response);
    };
    const { hostname } = new URL(url);
    process.nextTick(() => (/[a-z]\./.test(hostname) ? options.lookup(hostname, { all: true }, go) : go()));
    return request;
  };
  t.mock.method(http, 'get', answer);
  t.mock.method(dns, 'lookup', (hostname, _options, callback) => {
    const addresses = { 'listed.example.com': ['198.51.100.1', '203.0.113.7'], 'six.example.com': ['2001:db8::7'] }[hostname] ?? ['198.51.100.1'];
    callback(null, addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 })));
  });
  const load = url => fetchPublicFile(url, { refusedAddresses: REFUSED });

  // An address that is on the list is refused before a request is made, however it is written.
  for (const host of ['203.0.113.7', '3405803783', '0xcb.0x0.0x71.0x7', '[::ffff:203.0.113.7]', '[::ffff:cb00:7107]', '[2001:db8::7]', '[2001:0db8:0:0::7]']) {
    await assert.rejects(load(`http://${host}:8080/a.png`), /not a public address/, host);
  }
  assert.deepEqual(requested, []);

  // A name is checked by the addresses it resolves to, one refused address among them is enough.
  await assert.rejects(load('http://listed.example.com/a.png'), /not a public address: listed\.example\.com/);
  await assert.rejects(load('http://six.example.com/a.png'), /not a public address: six\.example\.com/);

  // The next address of a redirect is checked before it is asked.
  requested.length = 0;
  await assert.rejects(load('http://redirects.example.com/a.png'), /not a public address: 203\.0\.113\.7/);
  assert.deepEqual(requested, ['redirects.example.com']);

  // Other addresses pass as before, and without the list so does this one.
  assert.equal((await load('http://203.0.113.8/a.png')).data.toString(), 'bytes');
  assert.equal((await load('http://files.example.com/a.png')).data.toString(), 'bytes');
  assert.equal((await fetchPublicFile('http://203.0.113.7/a.png')).data.toString(), 'bytes');
  assert.equal((await fetchPublicFile('http://203.0.113.7/a.png', { refusedAddresses: [] })).data.toString(), 'bytes');
});

test('WiroClient takes refusedAddresses, copies the list and refuses an entry that is no IP address', () => {
  const list = [...REFUSED];
  const client = new WiroClient('test-key', undefined, undefined, { refusedAddresses: list });
  list.length = 0;
  assert.deepEqual(client.refusedAddresses, REFUSED);
  assert.deepEqual(new WiroClient('test-key').refusedAddresses, []);
  for (const wrong of ['', 'listed.example.com', '203.0.113.0/24', '203.0.113', 7, null]) {
    assert.throws(
      () => new WiroClient('test-key', undefined, undefined, { refusedAddresses: [wrong] }),
      { name: 'TypeError', message: /^refusedAddresses holds .*, which is not an IP address$/ },
      String(wrong),
    );
  }
});

test('every tool that downloads a link follows the client\'s refusedAddresses', { concurrency: false }, async (t) => {
  const url = 'http://203.0.113.7:8080/a.mp3';
  const downloads = t.mock.method(http, 'get', () => { throw new Error('a request was made'); });
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (target) => {
    paths.push(new URL(target).pathname);
    return new Response(JSON.stringify({
      result: true,
      errors: [],
      credential: {
        key: 'phone', title: 'Phone', credential_mode: 'api_key', connection_modes: [], oauth_provider: null,
        credential_schema: [{ key: 'music', type: 'fileinput', label: 'Hold Music', required: false, filetypes: ['audio/mpeg'], maxsize: 10240 }],
      },
    }));
  });
  const wiro = new WiroClient('test-key', undefined, 'https://api.example/v1', { refusedAddresses: REFUSED });

  await assert.rejects(wiro.uploadFile(url), /not a public address/);
  await assert.rejects(downloadAttachments({ kind: 'studio' }, [url], wiro.refusedAddresses), /not a public address/);
  assert.deepEqual(paths, []);

  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(wiro);
  const mcp = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
  t.after(() => Promise.all([mcp.close(), server.close()]));

  for (const [name, args] of [
    ['upload_file', { url }],
    ['send_agent_message', { agent: 'studio', message: 'use this', attachment_urls: [url] }],
    ['set_agent_credentials', { agent_guid: 'a'.repeat(36), fields: [{ credential: 'phone', field: 'music', value: url }] }],
  ]) {
    const result = await mcp.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /not a public address/, `${name}: ${result.content[0].text}`);
  }
  assert.equal(downloads.mock.callCount(), 0);
  assert.ok(paths.every(path => path === '/v1/Credentials/Detail'), paths.join(', '));
});
