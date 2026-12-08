const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const source = readFileSync(require('node:path').join(__dirname, '../instadmsweep.user.js'), 'utf8');

function harness(responses = []) {
  const calls = [];
  const location = { pathname: '/direct/t/100/', href: 'https://www.instagram.com/direct/t/100/', origin: 'https://www.instagram.com' };
  const document = { cookie: 'ds_user_id=42; csrftoken=test', querySelectorAll: () => [] };
  class XHR {}
  XHR.prototype.open = XHR.prototype.send = XHR.prototype.setRequestHeader = () => {};
  const window = { fetch: async (url, init) => {
    calls.push({ url, init });
    const item = responses.shift();
    if (!item) throw new Error('Unexpected request');
    return { ok: item.status === 200, status: item.status, json: async () => item.json };
  } };
  // Expose the engine inside the test sandbox, not in the distributed userscript.
  const cut = source.indexOf('  function init() {');
  const context = vm.createContext({ window, document, location, XMLHttpRequest: XHR,
    Headers, Request, URL, URLSearchParams, FormData, AbortController, AbortSignal,
    setTimeout: fn => setTimeout(fn, 0), clearTimeout });
  vm.runInContext(source.slice(0, cut) + '\n globalThis.api = { parsePage, graphql, collect, rememberThreads, rememberText, observeResponse, threads, readSession, captured, assertContext, diagnosticReport, inspectRequest, rememberListTemplate, listTemplates, profileFromHtml, validateOptions, requestUnsend, selectTargets, messageMedia, participantContact, contacts, profileUsername, readTemplateFor, appendProfileImage, prepareReadContext, trackObservation, documents, unsendAcceptance };})();', context);
  const job = { urlId: '100', auth: { userId: '42', csrfToken: 'test', fb_dtsg: 'test', lsd: 'test', appId: 'test' },
    thread: { threadId: '100', threadFbid: '200' }, controller: new AbortController() };
  return { ...context, calls, job };
}

function page(nodes, more = false, cursor = null) {
  return { fetch__SlideThread: { as_ig_direct_thread: { slide_messages: {
    edges: nodes.map(node => ({ node })), page_info: { has_previous_page: false, has_next_page: more, end_cursor: cursor },
  }, thread_fbid: '200', id: '100' } } };
}
const own = { message_id: 'mine', sender: { igid: '42' }, timestamp_ms: '1000', text_body: '<img src=x>' };

test('filters out messages from other senders', () => {
  const { api } = harness();
  const result = api.parsePage(page([own, { ...own, message_id: 'other', sender: { igid: '99' } }]), '42');
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].id, 'mine');
});

test('rejects sender_fbid without a verified Instagram identity', () => {
  const { api } = harness();
  assert.throws(() => api.parsePage(page([{ message_id: 'x', sender_fbid: '42' }]), '42'), /Sender identity/);
});

test('unknown responses and incomplete pagination are not treated as empty lists', () => {
  const { api } = harness();
  assert.throws(() => api.parsePage({}, '42'), /message format/);
  assert.throws(() => api.parsePage(page([], true), '42'), /cursor/);
});

test('GraphQL errors in HTTP 200 responses are failures', async () => {
  const { api, job } = harness([{ status: 200, json: { data: {}, errors: [{ message: 'denied' }] } }]);
  await assert.rejects(api.graphql('IGDMessageUnsendDialogOffMsysMutation', {}, job), /rejected/);
});

test('the GraphQL transport reports 429 without retrying on its own', async () => {
  const { api, job, calls } = harness([{ status: 429 }]);
  await assert.rejects(api.graphql('IGDMessageUnsendDialogOffMsysMutation', {}, job), /429/);
  assert.equal(calls.length, 1);
});

test('opening another conversation preserves the original unsend target', async () => {
  const { api, job, location, calls } = harness([{ status: 200, json: { data: { unsend: { success: true } } } }]);
  location.pathname = '/direct/t/999/';
  await api.requestUnsend({ id: 'original-message' }, job);
  const variables = JSON.parse(calls[0].init.body.get('variables'));
  assert.equal(variables.send_data.thread_id, '100');
  assert.equal(variables.message_id, 'original-message');
});

test('changing accounts prevents all further requests', async () => {
  const { api, job, document, calls } = harness();
  document.cookie = 'ds_user_id=99; csrftoken=test';
  await assert.rejects(api.requestUnsend({ id: 'test' }, job), /Account changed/);
  assert.equal(calls.length, 0);
});

test('a stop request prevents all further requests', async () => {
  const { api, job, calls } = harness();
  job.controller.abort();
  await assert.rejects(api.graphql('IGDMessageListOffMsysQuery', {}, job), { name: 'AbortError' });
  assert.equal(calls.length, 0);
});

test('identifiers from separate objects are never paired', () => {
  const { api } = harness();
  api.rememberThreads({ a: { thread_igid: '100' }, b: { thread_fbid: '200' } });
  assert.equal(api.threads.size, 0);
  api.rememberThreads({ thread_igid: '100', thread_fbid: '200' });
  assert.equal(api.threads.get('100').threadFbid, '200');
});

test('pagination follows cursors, deduplicates messages and sends no mutation', async () => {
  const { api, job, calls } = harness([
    { status: 200, json: { data: page([own], true, 'next') } },
    { status: 200, json: { data: page([own, { ...own, message_id: 'second' }]) } },
  ]);
  const result = await api.collect(job, () => {});
  assert.equal(result.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[1].init.body.get('variables')).after, 'next');
  assert.ok(calls.every(call => call.init.body.get('fb_api_req_friendly_name') === 'IGDMessageListOffMsysQuery'));
});

test('a repeated cursor invalidates collection', async () => {
  const { api, job } = harness([
    { status: 200, json: { data: page([own], true, 'same') } },
    { status: 200, json: { data: page([own], true, 'same') } },
  ]);
  await assert.rejects(api.collect(job, () => {}), /Pagination stalled/);
});

test('detects thread identifiers in a non-JSON JavaScript call', () => {
  const { api } = harness();
  api.rememberText('requireLazy([], function(){ start({"thread_fbid":"200","thread_igid":"100"}); });');
  assert.equal(api.threads.get('100').threadFbid, '200');
  api.rememberText('start({"thread_igid":"300"}, {"thread_fbid":"400"});');
  assert.equal(api.threads.has('300'), false);
});

test('reads prefixed JSON responses and legacy/v2 identifiers', () => {
  const { api } = harness();
  api.observeResponse('for (;;);{"thread":{"thread_id":"100","thread_v2_id":"200"}}');
  assert.equal(api.threads.get('100').threadFbid, '200');
});

test('resolves a conversation using a read-only request', async () => {
  const { api, calls, job } = harness([{ status: 200, json: {
    status: 'ok', thread: { thread_id: '100', thread_v2_id: '200' },
  } }]);
  Object.assign(api.captured, { fb_dtsg: 'test', lsd: 'test', appId: 'test' });
  const result = await api.readSession(job.controller.signal);
  assert.equal(result.thread.threadFbid, '200');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^\/api\/v1\/direct_v2\/threads\/100\//);
  assert.equal(calls[0].init.method, undefined);
});

test('rejects responses for another conversation', async () => {
  const { api, job } = harness([{ status: 200, json: {
    status: 'ok', thread: { thread_id: '999', thread_v2_id: '888' },
  } }]);
  Object.assign(api.captured, { fb_dtsg: 'test', lsd: 'test', appId: 'test' });
  await assert.rejects(api.readSession(job.controller.signal), /not recognized/);
});

test('accepts exact integers and rejects rounded identifiers', () => {
  const { api } = harness();
  api.rememberThreads({ thread_id: '100', thread_v2_id: 200 });
  assert.equal(api.threads.get('100').threadFbid, '200');
  api.rememberThreads({ thread_id: '999', thread_v2_id: Number.MAX_SAFE_INTEGER + 1 });
  assert.equal(api.threads.has('999'), false);
});

test('diagnostics contain no tokens, identifiers or message content', () => {
  const { api } = harness();
  api.captured.fb_dtsg = 'SECRET_TOKEN';
  api.rememberThreads({ thread_id: '123456789012345', thread_v2_id: '456789012345678', text: 'PRIVATE_MESSAGE' });
  const report = api.diagnosticReport();
  for (const secret of ['SECRET_TOKEN', '123456789012345', '456789012345678', 'PRIVATE_MESSAGE']) {
    assert.equal(report.includes(secret), false);
  }
});

test('resolves a thread_key URL distinct from both API identifiers', async () => {
  const { api, calls, job } = harness();
  Object.assign(api.captured, { fb_dtsg: 'test', lsd: 'test', appId: 'test' });
  api.rememberThreads({ thread_id: '300', thread_fbid: '200', thread_key: '100', id: '400' });
  const session = await api.readSession(job.controller.signal);
  assert.equal(session.thread.threadId, '300');
  assert.equal(session.thread.threadFbid, '200');
  assert.equal(calls.length, 0);
});

test('resolves an id URL without using that alias as threadId', async () => {
  const { api, job, calls } = harness();
  Object.assign(api.captured, { fb_dtsg: 'test', lsd: 'test', appId: 'test' });
  api.rememberThreads({ thread_igid: '300', thread_fbid: '200', id: '100' });
  const session = await api.readSession(job.controller.signal);
  assert.equal(session.thread.threadId, '300');
  assert.equal(calls.length, 0);
});

test('message identifiers and isolated keys are not thread aliases', () => {
  const { api } = harness();
  api.rememberThreads({ id: '100', thread_fbid: '200', message_id: 'mine' });
  api.rememberThreads({ thread_key: '100', nested: { thread_id: '300', thread_fbid: '200' } });
  assert.equal(api.threads.has('100'), false);
});

test('reuses a successful read template with its Relay options and identifier', async () => {
  const { api, job, calls } = harness([{ status: 200, json: { data: page([own]) } }]);
  const body = new URLSearchParams({ fb_api_req_friendly_name: 'CurrentMessageListQuery', doc_id: '555',
    variables: JSON.stringify({ id: '100', first: 20, after: null, requiredFlag: true }), __rev: '123' });
  const request = api.inspectRequest('/api/graphql', {}, body);
  const data = page([own]);
  Object.assign(data.fetch__SlideThread.as_ig_direct_thread, { id: '100', thread_fbid: '200' });
  api.rememberListTemplate({ data }, request);
  await api.graphql('IGDMessageListOffMsysQuery', { id: '200', first: 20, after: 'next' }, job);
  const sent = calls[0].init.body;
  assert.equal(sent.get('doc_id'), '555');
  assert.equal(sent.get('__rev'), '123');
  assert.equal(sent.get('fb_api_req_friendly_name'), 'CurrentMessageListQuery');
  assert.deepEqual(JSON.parse(sent.get('variables')), { id: '100', first: 20, after: 'next', requiredFlag: true });
});

test('failed queries, mutations and unrelated results cannot become templates', () => {
  const { api } = harness();
  const data = page([own]);
  Object.assign(data.fetch__SlideThread.as_ig_direct_thread, { id: '100', thread_fbid: '200' });
  const request = { name: 'MessageListQuery', variables: { id: '999', first: 20, after: null } };
  api.rememberListTemplate({ data }, request);
  api.rememberListTemplate({ data }, { ...request, name: 'UnsendMutation', variables: { id: '100' } });
  api.rememberListTemplate({ data, errors: [{ code: 1 }] }, { ...request, variables: { id: '100', first: 20, after: null } });
  assert.equal(api.listTemplates.size, 0);
});

test('GraphQL diagnostics retain the error code without its private message', async () => {
  const { api, job } = harness([{ status: 200, json: { errors: [{ code: 1675002, message: 'SECRET_DETAIL' }] } }]);
  await assert.rejects(api.graphql('IGDMessageListOffMsysQuery', {}, job), /rejected/);
  const report = api.diagnosticReport();
  assert.equal(report.includes('1675002'), true);
  assert.equal(report.includes('SECRET_DETAIL'), false);
});

test('counts pages before reporting progress against the total without downloading twice', async () => {
  const { api, job, calls } = harness([
    { status: 200, json: { data: page([own], true, 'next') } },
    { status: 200, json: { data: page([{ ...own, message_id: 'second' }]) } },
  ]);
  const events = [];
  const rendered = [];
  const result = await api.collect(job, (done, count, phase) => events.push({ done, count, ...phase }), {
    countFirst: true, onPage: messages => rendered.push(...messages),
  });
  assert.equal(calls.length, 2);
  assert.equal(result.length, 2);
  assert.equal(rendered.length, 2);
  const analyzing = events.filter(event => event.phase === 'analyze');
  assert.deepEqual(analyzing.map(event => [event.done, event.total]), [[0, 2], [1, 2], [2, 2]]);
  assert.ok(events.slice(0, 3).every(event => event.phase === 'count' && event.total === null));
});

test('stopping after page discovery renders nothing and sends no unsend requests', async () => {
  const { api, job, calls } = harness([{ status: 200, json: { data: page([own]) } }]);
  let displayed = 0;
  await assert.rejects(api.collect(job, (done, count, phase) => {
    if (phase.phase === 'analyze') job.controller.abort();
  }, { countFirst: true, onPage: () => displayed++ }), { name: 'AbortError' });
  assert.equal(displayed, 0);
  assert.equal(calls.length, 1);
});

test('preserves text and author, accepts CDN profile pictures and rejects arbitrary URLs', () => {
  const { api } = harness();
  const message = { ...own, text_body: 'Full text\nwith a line break',
    sender: { igid: '42', user_dict: { username: 'test_user', profile_pic_url: 'https://scontent.cdninstagram.com/avatar.jpg' } } };
  const first = api.parsePage(page([message]), '42').messages[0];
  assert.equal(first.author, 'test_user');
  assert.equal(first.avatar, 'https://scontent.cdninstagram.com/avatar.jpg');
  assert.equal(first.preview, message.text_body);
  message.sender.user_dict.profile_pic_url = 'https://untrusted.example/avatar.jpg';
  assert.equal(api.parsePage(page([message]), '42').messages[0].avatar, null);
});

test('finds the matching HTML profile picture without generated classes', () => {
  const { api, document } = harness();
  document.querySelectorAll = selector => selector === 'a[href]' ? [
    { getAttribute: () => '/other/', querySelector: () => ({ currentSrc: 'https://scontent.cdninstagram.com/other.jpg' }) },
    { getAttribute: () => '/ergolf/', querySelector: () => ({ currentSrc: '', getAttribute: () => 'https://scontent-cdg4-1.cdninstagram.com/avatar.jpg?a=1&b=2' }) },
  ] : [];
  assert.equal(api.profileFromHtml('@ERGOLF'), 'https://scontent-cdg4-1.cdninstagram.com/avatar.jpg?a=1&b=2');
  assert.equal(api.profileFromHtml('ergolf2'), null);
});

test('simulation sends no unsend request', async () => {
  const { api, job, calls } = harness();
  job.simulation = true;
  await api.requestUnsend({ id: 'test' }, job);
  assert.equal(calls.length, 0);
  // The GraphQL transport also blocks accidental direct mutation calls.
  await assert.rejects(api.graphql('IGDMessageUnsendDialogOffMsysMutation', {}, job), /simulation/);
  assert.equal(calls.length, 0);
});

test('real mode sends the mutation with the correct identifiers', async () => {
  const { api, job, calls } = harness([{ status: 200, json: { data: { unsend: { success: true } } } }]);
  await api.requestUnsend({ id: 'message-test' }, job);
  const vars = JSON.parse(calls[0].init.body.get('variables'));
  assert.deepEqual(vars, { message_id: 'message-test', send_data: { thread_id: '100' } });
});

test('options accept zero delays and reject invalid values or bounds', () => {
  const { api } = harness();
  assert.equal(api.validateOptions({ deleteDelay: 0 }).deleteDelay, 0);
  assert.equal(api.validateOptions({ countDelay: 1234 }).countDelay, 1234);
  for (const options of [{ countDelay: NaN }, { countDelay: -1 }, { deleteDelay: Infinity }, { timeout: 0 }, { feedLimit: 2 }, { feedLimit: 12.5 }]) {
    assert.throws(() => api.validateOptions(options));
  }
});

test('all messages are targeted by default with an optional explicit limit', () => {
  const { api } = harness();
  const messages = [{ ...own, date: 1000 }, { ...own, message_id: 'two', date: 2000 }];
  assert.equal(api.selectTargets(messages).length, messages.length);
  assert.equal(api.selectTargets(messages)[0].message_id, 'two');
  assert.equal(messages[0].message_id, 'mine');
  assert.equal(api.selectTargets(messages, 1).length, 1);
  assert.equal(api.selectTargets(messages, 100).length, 2);
  assert.throws(() => api.selectTargets(messages, 0));
});

test('retries a failed unsend and continues after success', async () => {
  const { api, job, calls } = harness([
    { status: 500 }, { status: 200, json: { errors: [{ code: 123 }] } },
    { status: 200, json: { data: { unsend: { success: true } } } },
  ]);
  await api.requestUnsend({ id: 'test' }, job);
  assert.equal(calls.length, 3);
  assert.equal(JSON.parse(api.diagnosticReport()).retries.length, 2);
});

test('stops on the fifth failure without sending a sixth request', async () => {
  const { api, job, calls } = harness(Array.from({ length: 5 }, () => ({ status: 500 })));
  await assert.rejects(api.requestUnsend({ id: 'test' }, job), /stopped/);
  assert.equal(calls.length, 5);
  const retry = JSON.parse(api.diagnosticReport()).retries;
  assert.equal(retry[4].attempt, 5);
  assert.equal(retry[4].outcome, 'stopped');
});

test('an explicit failure in data cannot be treated as success', async () => {
  const { api, job, calls } = harness(Array.from({ length: 5 }, () => ({ status: 200, json: { data: { unsend: { success: false } } } })));
  await assert.rejects(api.requestUnsend({ id: 'test' }, job), /stopped/);
  assert.equal(calls.length, 5);
});

test('extracts CDN images and audio without external links or quoted replies', () => {
  const { api } = harness();
  const media = api.messageMedia({ attachments: [
    { __typename: 'ImageAttachment', image_versions2: { candidates: [{ url: 'https://scontent.cdninstagram.com/photo.jpg' }, { url: 'https://scontent.cdninstagram.com/photo-small.jpg' }] } },
    { __typename: 'AudioAttachment', audio_url: 'https://scontent.xx.fbcdn.net/voice.m4a' },
    { __typename: 'ImageAttachment', url: 'https://untrusted.example/no.jpg' },
  ], replied_to_message: { image_url: 'https://scontent.cdninstagram.com/other.jpg' } });
  assert.equal(media.length, 2);
  assert.equal(media[0].type, 'image');
  assert.equal(media[1].type, 'audio');
});

test('finds voice messages outside content in voice_media.media.audio', () => {
  const { api } = harness();
  const message = { ...own, content: null, text_body: null, content_type: 'VOICE_MEDIA',
    voice_media: { media: { audio: { audio_src: 'https://scontent.xx.fbcdn.net/voice.m4a' } } } };
  const result = api.parsePage(page([message]), '42').messages[0];
  assert.equal(result.media.length, 1);
  assert.equal(result.media[0].type, 'audio');
  assert.equal(result.preview, '');
  assert.equal(api.diagnosticReport().includes('https://'), false);
});

test('recognizes voice attachment types and retains only their shape in diagnostics', () => {
  const { api } = harness();
  const message = { ...own, content: { attachments: [
    { attachment_type: 'VOICE_MESSAGE', payload: { url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=PRIVATE_ID' } },
  ] } };
  const result = api.parsePage(page([message]), '42').messages[0];
  assert.equal(result.media[0].type, 'audio');
  const report = api.diagnosticReport();
  assert.equal(report.includes('PRIVATE_ID'), false);
  assert.equal(report.includes('audio'), true);
});

test('keeps a reel URL scoped to its own preview', () => {
  const { api } = harness();
  const media = api.messageMedia({ attachments: [
    { target_url: 'https://www.instagram.com/reel/ABC_123/?utm_source=test', preview_image: { uri: 'https://scontent.cdninstagram.com/reel.jpg' } },
    { image_url: 'https://scontent.cdninstagram.com/photo.jpg' },
  ] });
  assert.equal(media[0].href, 'https://www.instagram.com/reel/ABC_123/');
  assert.equal(media[1].href, undefined);
});

test('keeps four distinct images without duplicating resolution variants', () => {
  const { api } = harness();
  const media = api.messageMedia({ attachments: Array.from({ length: 4 }, (_,i) => ({
    image_versions2: { candidates: [{ url: `https://scontent.cdninstagram.com/${i}.jpg` }, { url: `https://scontent.cdninstagram.com/${i}-small.jpg` }] },
  })) });
  assert.equal(media.length, 4);
  assert.ok(media.every(item => !item.url.includes('small')));
});

test('an external URL cannot become a clickable reel target', () => {
  const { api } = harness();
  const media = api.messageMedia({ target_url: 'https://untrusted.example/reel/ABC/', image_url: 'https://scontent.cdninstagram.com/photo.jpg' });
  assert.equal(media[0].href, undefined);
});

test('identifies the recipient without confusing them with the signed-in user', () => {
  const { api } = harness();
  const result = api.participantContact({ users: [
    { id: '42', username: 'me' },
    { id: '99', username: 'ergolf', profile_pic_url: 'https://scontent.cdninstagram.com/ergolf.jpg' },
  ] }, '42');
  assert.equal(result.name, '@ergolf');
  assert.equal(result.avatar, 'https://scontent.cdninstagram.com/ergolf.jpg');
});

test('uses group titles and handles missing participants', () => {
  const { api } = harness();
  assert.equal(api.participantContact({ thread_title: 'Friends', is_group: true, users: [{ id: '99', username: 'ergolf' }] }, '42').name, 'Friends');
  assert.equal(api.participantContact({ users: null }, '42'), null);
});

test('an empty final page is a normal completion even when previous pages exist', async () => {
  const { api, job, calls } = harness();
  const data = page([]);
  data.fetch__SlideThread.as_ig_direct_thread.slide_messages.page_info.has_previous_page = true;
  assert.equal(api.parsePage(data, '42').cursor, null);
  assert.equal(api.parsePage(data, '42').messages.length, 0);
});

test('a valid empty conversation needs only one read and no mutation', async () => {
  const { api, job, calls } = harness([{ status: 200, json: { data: page([]) } }]);
  const messages = await api.collect(job, () => {}, { countFirst: true });
  assert.equal(messages.length, 0);
  assert.equal(calls.length, 1);
});

test('server error 1675012 is never interpreted as an empty conversation', async () => {
  const { api, job } = harness([{ status: 200, json: { errors: [{ code: 1675012, severity: 'CRITICAL', message: 'missing_required_variable_value' }] } }]);
  await assert.rejects(api.collect(job, () => {}), /rejected/);
  assert.equal(JSON.parse(api.diagnosticReport()).lastGraphql.errorCodes[0].reason, 'missing_required_variable_value');
});

test('captures an opaque Relay ID and a nested native response, including empty results', async () => {
  const thread = { id: 'Relay:OpaqueThread', thread_fbid: '200', slide_messages: {
    edges: [], page_info: { has_next_page: false, has_previous_page: true, end_cursor: null },
  } };
  const { api, job, calls } = harness([{ status: 200, json: { data: { modern_thread: { result: thread } } } }]);
  api.rememberListTemplate({ data: { modern_thread: { result: thread } } }, {
    name: 'ModernMessageListQuery', docId: '555', params: new URLSearchParams(),
    variables: { id: 'Relay:OpaqueThread', first: 20, after: null },
  });
  const messages = await api.collect(job, () => {});
  assert.equal(messages.length, 0);
  assert.equal(JSON.parse(calls[0].init.body.get('variables')).id, 'Relay:OpaqueThread');
  assert.equal(calls[0].init.body.get('doc_id'), '555');
});

test('matches profile pictures by profile URL without reading localized alt text', () => {
  const { api, document } = harness();
  const image = { currentSrc: 'https://scontent.cdninstagram.com/profile.jpg', getAttribute: () => 'Unrelated localized text' };
  document.querySelectorAll = selector => selector === 'a[href]' ? [
    { getAttribute: () => '/someone_else/', querySelector: () => image },
    { getAttribute: () => 'https://www.instagram.com/ERGOLF/?source=profile', querySelector: () => image },
  ] : [];
  assert.equal(api.profileFromHtml('@ergolf'), 'https://scontent.cdninstagram.com/profile.jpg');
  assert.equal(api.profileFromHtml('ergolf2'), null);
});

test('rejects navigation routes and external links as profile identities', () => {
  const { api } = harness();
  assert.equal(api.profileUsername('/Ergolf/'), 'ergolf');
  for (const href of ['/direct/', '/accounts/', '/reels/', '/stories/name/', 'https://other.example/ergolf/', 'javascript:alert(1)', null]) {
    assert.equal(api.profileUsername(href), null);
  }
});

test('captures initial queries without after, FormData bodies and header-only operation names', () => {
  const { api } = harness();
  const form = new FormData();
  form.set('doc_id', '555');
  form.set('variables', JSON.stringify({ id: '200', first: 20 }));
  const request = api.inspectRequest('/api/graphql', { 'x-fb-friendly-name': 'ModernMessageListQuery' }, form);
  api.observeResponse(JSON.stringify({ data: page([own]) }, null, 2), request);
  assert.equal(api.listTemplates.get('200').docId, '555');
  assert.equal(api.listTemplates.get('200').identityField, 'thread_fbid');
});

test('a validated read template targets the next conversation instead of keeping the old identifier', async () => {
  const data = page([own]);
  data.fetch__SlideThread.as_ig_direct_thread.thread_fbid = '300';
  data.fetch__SlideThread.as_ig_direct_thread.id = '900';
  const { api, job, calls } = harness([{ status: 200, json: { data } }]);
  api.rememberListTemplate({ data: page([own]) }, {
    name: 'ModernMessageListQuery', docId: '555', params: new URLSearchParams(), variables: { id: '200', first: 20, requiredFlag: true },
  });
  job.thread = { threadId: '800', threadFbid: '300' };
  const result = await api.collect(job, () => {});
  assert.equal(result.length, 1);
  const vars = JSON.parse(calls[0].init.body.get('variables'));
  assert.equal(vars.id, '300');
  assert.equal(vars.after, null);
  assert.equal(vars.requiredFlag, true);
  assert.equal(calls[0].init.body.get('doc_id'), '555');
});

test('a response for the old conversation is rejected after rebinding a read template', async () => {
  const { api, job } = harness([{ status: 200, json: { data: page([own]) } }]);
  api.rememberListTemplate({ data: page([own]) }, {
    name: 'ModernMessageListQuery', docId: '555', params: new URLSearchParams(), variables: { id: '200', first: 20 },
  });
  job.thread = { threadId: '800', threadFbid: '300' };
  await assert.rejects(api.collect(job, () => {}), /starting conversation/);
});

test('does not rebind templates across accounts or guess an opaque Relay identifier', () => {
  const { api, job } = harness();
  api.rememberListTemplate({ data: page([own]) }, {
    name: 'ModernMessageListQuery', docId: '555', params: new URLSearchParams(), variables: { id: '200', first: 20 },
  });
  job.auth.userId = '99';
  assert.equal(api.readTemplateFor(job), null);
  api.listTemplates.clear();
  const data = page([own]);
  data.fetch__SlideThread.as_ig_direct_thread.id = 'Relay:Opaque';
  api.rememberListTemplate({ data }, {
    name: 'ModernMessageListQuery', docId: '555', params: new URLSearchParams(), variables: { id: 'Relay:Opaque', first: 20 },
  });
  job.auth.userId = '42';
  job.thread = { threadId: '800', threadFbid: '300' };
  assert.equal(api.readTemplateFor(job), null);
});

test('prefers the loaded native profile picture over an unloaded duplicate', () => {
  const { api, document } = harness();
  const stale = { currentSrc: 'https://scontent.cdninstagram.com/stale.jpg', complete: false,
    getAttribute: () => null };
  const loaded = { currentSrc: 'https://scontent-cdg4-1.cdninstagram.com/native.jpg?a=1&b=2', complete: true, naturalWidth: 150,
    getAttribute: () => null };
  document.querySelectorAll = selector => selector === 'a[href]'
    ? [{ getAttribute: () => '/ergolf/', querySelector: () => stale }, { getAttribute: () => '/ergolf/', querySelector: () => loaded }]
    : [];
  assert.equal(api.profileFromHtml('@ergolf'), loaded.currentSrc);
});

test('tries the API picture after a failed HTML picture, then keeps the initial if both fail', () => {
  const { api, document } = harness();
  const handlers = {};
  let removed = false;
  const image = { style: {}, addEventListener: (type, callback) => handlers[type] = callback, remove: () => removed = true };
  document.createElement = () => image;
  const container = { style: {}, append: () => {} };
  api.appendProfileImage(container, ['https://scontent.cdninstagram.com/native.jpg', 'https://scontent.cdninstagram.com/api.jpg']);
  assert.equal(image.src, 'https://scontent.cdninstagram.com/native.jpg');
  assert.equal(image.referrerPolicy, 'origin-when-cross-origin');
  handlers.error();
  assert.equal(image.src, 'https://scontent.cdninstagram.com/api.jpg');
  assert.equal(removed, false);
  handlers.error();
  assert.equal(removed, true);
});

test('never mixes an observed read document ID with unrelated fallback variables', async () => {
  const { api, job, calls } = harness([{ status: 200, json: { data: page([]) } }]);
  const previous = api.documents.get('IGDMessageListOffMsysQuery');
  api.inspectRequest('/api/graphql', {}, new URLSearchParams({
    fb_api_req_friendly_name: 'IGDMessageListOffMsysQuery', doc_id: '999',
    variables: JSON.stringify({ id: '200', first: 20, newRequiredFlag: true }),
  }));
  await api.collect(job, () => {});
  assert.equal(calls[0].init.body.get('doc_id'), previous);
});

test('waits for pending capture and freezes a complete read context for the operation', async () => {
  const { api, job } = harness();
  let finish;
  api.trackObservation(new Promise(resolve => finish = resolve));
  Promise.resolve().then(() => {
    api.rememberListTemplate({ data: page([]) }, {
      name: 'ModernMessageListQuery', docId: '555', params: new URLSearchParams(), variables: { id: '200', first: 20, requiredFlag: true },
    });
    finish();
  });
  await api.prepareReadContext(job);
  assert.equal(job.readTemplate.docId, '555');
  api.listTemplates.get('200').variables.requiredFlag = false;
  assert.equal(job.readTemplate.variables.requiredFlag, true);
});

test('completes two consecutive conversations with distinct native schemas and no shared stale state', async () => {
  const secondData = page([{ ...own, message_id: 'second-message' }]);
  secondData.fetch__SlideThread.as_ig_direct_thread.thread_fbid = '300';
  secondData.fetch__SlideThread.as_ig_direct_thread.id = '900';
  const { api, job, calls, location } = harness([
    { status: 200, json: { data: page([own]) } },
    { status: 200, json: { data: { unsend: { success: true } } } },
    { status: 200, json: { data: secondData } },
    { status: 200, json: { data: { unsend: { success: true } } } },
  ]);
  api.rememberListTemplate({ data: page([own]) }, {
    name: 'FirstMessageListQuery', docId: '555', params: new URLSearchParams(), variables: { id: '200', first: 20, firstRequiredFlag: true },
  });
  await api.prepareReadContext(job);
  const firstMessages = await api.collect(job, () => {});
  await api.requestUnsend(firstMessages[0], job);
  location.pathname = '/direct/t/900/';
  const next = { ...job, urlId: '900', thread: { threadId: '800', threadFbid: '300' }, controller: new AbortController(), readContextReady: false };
  let finish;
  api.trackObservation(new Promise(resolve => finish = resolve));
  Promise.resolve().then(() => {
    api.rememberListTemplate({ data: secondData }, {
      name: 'SecondMessageListQuery', docId: '777', params: new URLSearchParams(), variables: { id: '300', first: 20, secondRequiredFlag: true },
    });
    finish();
  });
  await api.prepareReadContext(next);
  const secondMessages = await api.collect(next, () => {});
  await api.requestUnsend(secondMessages[0], next);
  assert.equal(calls.length, 4);
  assert.equal(calls[2].init.body.get('doc_id'), '777');
  const secondVariables = JSON.parse(calls[2].init.body.get('variables'));
  assert.equal(secondVariables.id, '300');
  assert.equal(secondVariables.secondRequiredFlag, true);
  assert.equal(secondVariables.firstRequiredFlag, undefined);
  assert.equal(JSON.parse(calls[3].init.body.get('variables')).send_data.thread_id, '800');
});

test('deduplicates signed URLs and CDN resolution variants of the same image', () => {
  const { api } = harness();
  const result = api.messageMedia({ attachments: [
    { image_url: 'https://scontent-a.cdninstagram.com/v/t51/123_456_789_n.jpg?stp=large&oh=one&oe=123' },
    { image_url: 'https://scontent-b.cdninstagram.com/v/t51/123_456_789_s.jpg?stp=small&oh=two&oe=456' },
    { image_url: 'https://scontent-a.cdninstagram.com/v/t51/987_654_321_n.jpg?oh=three' },
  ] });
  assert.equal(result.length, 2);
});

test('does not render a thumbnail in addition to the original in the same attachment', () => {
  const { api } = harness();
  const result = api.messageMedia({ image_url: 'https://scontent.cdninstagram.com/original.jpg',
    thumbnail_url: 'https://scontent.cdninstagram.com/thumbnail.jpg',
    preview_image: { uri: 'https://scontent.cdninstagram.com/preview.jpg' } });
  assert.equal(result.length, 1);
  assert.equal(result[0].url, 'https://scontent.cdninstagram.com/original.jpg');
});

test('preserves distinct assets selected by query parameters', () => {
  const { api } = harness();
  const result = api.messageMedia({ attachments: [
    { image_url: 'https://scontent.cdninstagram.com/image?id=1&oh=a' },
    { image_url: 'https://scontent.cdninstagram.com/image?id=2&oh=b' },
  ] });
  assert.equal(result.length, 2);
});

test('records the actual Instagram unsend boolean rather than only its shape', async () => {
  const { api, job, calls } = harness([{ status: 200, json: { data: { direct_unsend_message: true } } }]);
  await api.requestUnsend({ id: 'test' }, job);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(api.diagnosticReport()).lastGraphql.unsendAccepted, true);
});

test('an Instagram false result retries five times and never counts as success', async () => {
  const { api, job, calls } = harness(Array.from({ length: 5 }, () => ({ status: 200, json: { data: { direct_unsend_message: false } } })));
  await assert.rejects(api.requestUnsend({ id: 'test' }, job), /stopped/);
  assert.equal(calls.length, 5);
  assert.equal(JSON.parse(api.diagnosticReport()).lastGraphql.unsendAccepted, false);
});

test('unrelated response objects are not accepted as successful unsends', () => {
  const { api } = harness();
  assert.equal(api.unsendAcceptance({ fetch__SlideThread: { id: '200' } }), null);
  assert.equal(api.unsendAcceptance({ direct_unsend_message: null }), null);
  assert.equal(api.unsendAcceptance({ direct_unsend_message: false, other: { success: true } }), false);
});

