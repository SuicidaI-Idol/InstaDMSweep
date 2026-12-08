// ==UserScript==
// @name         InstaDMSweep
// @namespace    instadmsweep.local
// @version      0.9.2
// @description  Analyze and unsend your Instagram messages using GraphQL.
// @license      GPL-3.0-only
// @match        https://www.instagram.com/*
// @match        https://instagram.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  if (window.__instadmsweepInstalled) return;
  window.__instadmsweepInstalled = true;

  // Adapted from dustfeather/uninsta (GPL-3.0). See THIRD_PARTY_NOTICES.md.
  const LIST_NAME = 'IGDMessageListOffMsysQuery';
  const UNSEND_NAME = 'IGDMessageUnsendDialogOffMsysMutation';
  const documents = new Map([[LIST_NAME, '26252548844395561'], [UNSEND_NAME, '24812777031749983']]);
  const threads = new Map();
  const contacts = new Map();
  const listTemplates = new Map();
  const captured = {};
  const pendingObservations = new Set();
  const diagnostics = { version: '0.9.2', graphqlResponses: 0, directResponses: 0, candidates: [], resolver: null, lastGraphql: null, retries: [], mediaContents: [], readTemplates: 0, readRequests: [], run: null };
  const DEFAULT_OPTIONS = { countDelay: 500, deleteDelay: 1500, timeout: 30000, feedLimit: 100 };

  function validateOptions(values) {
    const options = { ...DEFAULT_OPTIONS, ...values };
    for (const key of ['countDelay', 'deleteDelay']) {
      if (!Number.isFinite(options[key]) || options[key] < 0 || options[key] > 60000) throw new Error('Delays must be between 0 and 60 seconds.');
    }
    if (!Number.isInteger(options.timeout) || options.timeout < 1000 || options.timeout > 120000) throw new Error('The API timeout must be between 1 and 120 seconds.');
    if (!Number.isInteger(options.feedLimit) || options.feedLimit < 10 || options.feedLimit > 1000) throw new Error('The card limit must be between 10 and 1000.');
    return options;
  }
  const nativeFetch = window.fetch.bind(window);

  function identifier(value) {
    if (typeof value === 'string' && /^\d+$/.test(value)) return value;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
    return null;
  }

  function shape(value, depth = 0) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return { array: value.length, item: depth < 3 && value.length ? shape(value[0], depth + 1) : undefined };
    if (typeof value !== 'object') return typeof value;
    if (depth >= 3) return 'object';
    return Object.fromEntries(Object.keys(value).filter(key => /^[A-Za-z_][A-Za-z_0-9]{0,70}$/.test(key))
      .slice(0, 25).map(key => [key, shape(value[key], depth + 1)]));
  }

  function diagnosticReport() {
    return JSON.stringify({ ...diagnostics, generatedAt: new Date().toISOString(), onConversation: Boolean(currentThread()),
      urlIdLength: currentThread()?.length || 0, knownAssociations: threads.size,
      currentMatched: threads.has(currentThread()),
      currentListTemplate: listTemplates.has(threads.get(currentThread())?.threadFbid),
      sessionFields: { appId: Boolean(captured.appId), dtsg: Boolean(captured.fb_dtsg), lsd: Boolean(captured.lsd) },
    }, null, 2);
  }

  function currentThread() {
    return location.pathname.match(/^\/direct\/t\/(\d+)\/?$/)?.[1] || null;
  }

  function cookie(name) {
    const value = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return value ? decodeURIComponent(value[1]) : null;
  }

  function rememberThreads(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 40) return;
    // Both identifiers must come from the same object, never from
    // unrelated matches elsewhere on the page.
    const igid = identifier(value.thread_igid ?? value.thread_id);
    const fbid = identifier(value.thread_fbid ?? value.thread_v2_id);
    if (diagnostics.candidates.length < 12 && Object.keys(value).some(key => /^(thread_igid|thread_fbid|thread_id|thread_v2_id)$/.test(key))) {
      const candidate = JSON.stringify(shape(value));
      if (!diagnostics.candidates.includes(candidate)) diagnostics.candidates.push(candidate);
    }
    if (igid && fbid) {
      const contact = participantContact(value, cookie('ds_user_id'));
      if (contact) contacts.set(fbid, contact);
      const thread = { threadId: igid, threadFbid: fbid };
      // The web URL may use a third key (thread_key or id), distinct
      // from the identifiers used for reading and unsending. Register it
      // only when the same object provides both API identifiers.
      for (const alias of [igid, fbid, identifier(value.thread_key), identifier(value.id)]) {
        if (alias) threads.set(alias, thread);
      }
    }
    for (const child of Object.values(value)) rememberThreads(child, depth + 1);
  }

  function rememberText(text) {
    try { rememberThreads(JSON.parse(text)); } catch {}
    // Initial data may be embedded in a JavaScript call rather than JSON.
    // Restrict matching to one flat object to avoid mixing conversations.
    for (const object of text.matchAll(/\{[^{}]{0,8000}\}/g)) {
      const igid = object[0].match(/"thread_igid"\s*:\s*"(\d+)"/);
      const fbid = object[0].match(/"thread_fbid"\s*:\s*"(\d+)"/);
      if (igid && fbid) rememberThreads({ thread_igid: igid[1], thread_fbid: fbid[1] });
    }
  }

  function observeResponse(text, request) {
    // Some JSON responses include a prefix to prevent JavaScript execution.
    const clean = text.replace(/^\s*for\s*\(;;\);\s*/, '');
    let responses;
    try { responses = [JSON.parse(clean)]; } catch { responses = clean.split('\n'); }
    for (const line of responses) {
      try {
        const json = typeof line === 'string' ? JSON.parse(line) : line;
        rememberThreads(json);
        rememberListTemplate(json, request);
      } catch {}
    }
  }

  function rememberListTemplate(json, request) {
    if (!request || json.errors?.length || !/Query(?:_connection)?$/.test(request.name)) return;
    // Initial requests may omit the null after cursor entirely.
    if (request.variables.first == null && !Object.hasOwn(request.variables, 'after') && !/Message.*List|List.*Message/.test(request.name)) return;
    if (request.variables.last != null || request.variables.before != null) return;
    const requested = request.variables.id;
    if (typeof requested !== 'string' || !requested) return;
    // Relay IDs can be opaque strings rather than decimal thread IDs.
    // Match the exact requested value against the returned thread, including
    // threads nested under a different GraphQL root field.
    function find(value, path = [], depth = 0) {
      if (!value || typeof value !== 'object' || depth > 16) return;
      const fbid = identifier(value.thread_fbid);
      if (fbid && Array.isArray(value.slide_messages?.edges) &&
        [value.id, value.thread_fbid, value.thread_key, value.thread_igid, value.thread_id].includes(requested)) {
        const identityField = ['thread_fbid', 'thread_igid', 'thread_id', 'thread_key', 'id'].find(key => value[key] === requested);
        listTemplates.set(fbid, { ...request, responsePath: path, identityField,
          accountId: request.accountId || cookie('ds_user_id') });
        diagnostics.readTemplates = listTemplates.size;
        return;
      }
      for (const [key, child] of Object.entries(value)) find(child, [...path, key], depth + 1);
    }
    find(json.data);
  }

  function readTemplateFor(job) {
    const direct = listTemplates.get(job.thread.threadFbid);
    if (direct && direct.accountId === job.auth.userId) return direct;
    // Rebind only verified identifier namespaces, never opaque Relay IDs or
    // unknown aliases. Always validate the returned thread before using data.
    for (const template of [...listTemplates.values()].reverse()) {
      if (template.accountId !== job.auth.userId) continue;
      const id = template.identityField === 'thread_fbid' ? job.thread.threadFbid
        : ['thread_igid', 'thread_id'].includes(template.identityField) ? job.thread.threadId : null;
      if (!id) continue;
      return { ...template, variables: { ...template.variables, id }, borrowed: true };
    }
    return null;
  }

  function trackObservation(promise) {
    const observed = promise.catch(() => {});
    pendingObservations.add(observed);
    observed.then(() => pendingObservations.delete(observed));
  }

  async function prepareReadContext(job) {
    // Let in-flight native responses finish pairing document IDs with their
    // required variables before choosing the template for this operation.
    const deadline = Date.now() + 2000;
    while (pendingObservations.size && Date.now() < deadline) {
      assertContext(job);
      await wait(50, job.controller.signal);
    }
    assertContext(job);
    const template = readTemplateFor(job);
    job.readTemplate = template ? { ...template, params: new URLSearchParams(template.params),
      variables: JSON.parse(JSON.stringify(template.variables)), responsePath: [...template.responsePath] } : null;
    job.readDocument = documents.get(LIST_NAME);
    job.readContextReady = true;
  }

  function inspectRequest(url, headers, body) {
    try {
      const target = new URL(url, location.href);
      if (target.origin !== location.origin) return;
      const values = new Headers(headers);
      const appId = values.get('x-ig-app-id');
      if (appId) captured.appId = appId;
      if (!target.pathname.includes('graphql')) return;
      let params = typeof body === 'string' || body instanceof URLSearchParams
        ? new URLSearchParams(body) : null;
      if (!params && typeof FormData !== 'undefined' && body instanceof FormData) {
        params = new URLSearchParams();
        for (const [key, value] of body.entries()) if (typeof value === 'string') params.append(key, value);
      }
      if (!params) return;
      for (const key of ['fb_dtsg', 'lsd']) {
        if (params.get(key)) captured[key] = params.get(key);
      }
      const name = params.get('fb_api_req_friendly_name') || values.get('x-fb-friendly-name');
      // Do not update the read document ID independently of its variables.
      // Native read requests are adopted only as complete validated templates.
      if (name === UNSEND_NAME && /^\d+$/.test(params.get('doc_id') || '')) {
        documents.set(name, params.get('doc_id'));
      }
      const variables = JSON.parse(params.get('variables') || '{}');
      if (typeof name === 'string' && /^\d+$/.test(params.get('doc_id') || '')) {
        if (/Message|Thread|Direct/.test(name) && diagnostics.readRequests.length < 16) {
          const schema = JSON.stringify({ name, variables: shape(variables) });
          if (!diagnostics.readRequests.includes(schema)) diagnostics.readRequests.push(schema);
        }
        return { name, docId: params.get('doc_id'), params: new URLSearchParams(params), variables, accountId: cookie('ds_user_id') };
      }
    } catch { /* Observation must never interrupt Instagram. */ }
  }

  window.fetch = function (input, init) {
    const url = input instanceof Request ? input.url : String(input);
    let inspected = Promise.resolve(inspectRequest(url, init?.headers || (input instanceof Request ? input.headers : undefined), init?.body));
    if (input instanceof Request && !init?.body && !input.bodyUsed) {
      inspected = input.clone().text().then(body => inspectRequest(url, init?.headers || input.headers, body)).catch(() => undefined);
    }
    const response = nativeFetch(input, init);
    // Inspect only Instagram API responses without retaining their message content.
    try {
      const target = new URL(url, location.href);
      if (target.origin === location.origin && (target.pathname.includes('graphql') || target.pathname.includes('/direct_v2/'))) {
        diagnostics[target.pathname.includes('graphql') ? 'graphqlResponses' : 'directResponses']++;
        trackObservation(Promise.all([response.then(result => result.clone().text()), inspected])
          .then(([text, request]) => observeResponse(text, request)));
      }
    } catch { /* Invalid URL. */ }
    return response;
  };

  // Some versions of the site use XMLHttpRequest instead of fetch.
  const xhrMeta = new WeakMap();
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalHeader = XMLHttpRequest.prototype.setRequestHeader;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    xhrMeta.set(this, { url: String(url), headers: {} });
    return originalOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    const meta = xhrMeta.get(this);
    if (meta) meta.headers[name] = value;
    return originalHeader.call(this, name, value);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const meta = xhrMeta.get(this);
    if (meta) {
      const request = inspectRequest(meta.url, meta.headers, body);
      let target;
      try { target = new URL(meta.url, location.href); } catch {}
      if (target?.origin === location.origin && (target.pathname.includes('graphql') || target.pathname.includes('/direct_v2/'))) {
        diagnostics[target.pathname.includes('graphql') ? 'graphqlResponses' : 'directResponses']++;
        let settle;
        trackObservation(new Promise(resolve => { settle = resolve; }));
        this.addEventListener('loadend', () => settle(), { once: true });
        // A hanging native request must not retain an observation indefinitely.
        setTimeout(() => settle(), 30000);
        this.addEventListener('load', () => {
          try {
            if (this.responseType === 'json') {
              rememberThreads(this.response);
              rememberListTemplate(this.response, request);
            } else observeResponse(this.responseText, request);
          } catch {}
        }, { once: true });
      }
    }
    return originalSend.call(this, body);
  };

  async function readSession(signal, timeout = DEFAULT_OPTIONS.timeout) {
    const urlId = currentThread();
    const userId = cookie('ds_user_id');
    for (const script of document.querySelectorAll('script:not([src])')) {
      const text = script.textContent || '';
      captured.fb_dtsg ||= text.match(/"DTSGInit(?:ial)?Data"\s*,\s*\[\]\s*,\s*\{\s*"token"\s*:\s*"([^"]+)"/)?.[1];
      captured.lsd ||= text.match(/"LSD"\s*,\s*\[\]\s*,\s*\{\s*"token"\s*:\s*"([^"]+)"/)?.[1];
      captured.appId ||= text.match(/"(?:X-IG-App-ID|instagramWebDesktopFBAppId)"\s*:\s*"?(\d+)"?/i)?.[1];
      rememberText(text);
    }
    for (const [field, moduleName] of [['fb_dtsg', 'DTSGInitialData'], ['lsd', 'LSD']]) {
      try { captured[field] ||= window.require?.(moduleName)?.token; } catch {}
    }
    try { captured.appId ||= String(window.require?.('InstagramWebBrowserAppId')?.APP_ID || ''); } catch {}
    const auth = { ...captured, csrfToken: cookie('csrftoken'), userId: cookie('ds_user_id') };
    if (!auth.csrfToken || !auth.userId) throw new Error('Instagram session not found. Sign in again and reload the page.');
    if (!auth.fb_dtsg || !auth.lsd || !auth.appId) {
      throw new Error('Incomplete API session. Reload this conversation directly and try again.');
    }
    let thread = threads.get(urlId);
    if (!thread && urlId) {
      // Read-only request: ask the server to map the URL to the legacy and v2
      // identifiers instead of guessing one from the other.
      const response = await nativeFetch(`/api/v1/direct_v2/threads/${encodeURIComponent(urlId)}/?limit=1`, {
        credentials: 'same-origin',
        headers: { 'x-ig-app-id': auth.appId, 'x-csrftoken': auth.csrfToken },
        signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(timeout)]),
      });
      diagnostics.resolver = { http: response.status };
      if (response.status === 429) throw new Error('Instagram rate limit (429). Try again later.');
      if (response.ok) {
        let json;
        try { json = await response.json(); } catch {}
        diagnostics.resolver.shape = shape(json);
        if (json?.status !== 'fail') rememberThreads(json?.thread);
        thread = threads.get(urlId);
      }
    }
    signal?.throwIfAborted();
    if (currentThread() !== urlId || cookie('ds_user_id') !== userId) {
      throw new Error('Conversation or account changed during detection. Start again.');
    }
    if (!thread) throw new Error('Conversation not recognized. Open Diagnostics and share the report to help update detection.');
    return { auth, thread };
  }

  function assertContext(job) {
    job.controller.signal.throwIfAborted();
    // Keep the identifiers captured at startup even when the user
    // opens another conversation in the application.
    if (cookie('ds_user_id') !== job.auth.userId) {
      throw new Error('Account changed: operation stopped.');
    }
  }

  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  async function graphql(name, variables, job) {
    assertContext(job);
    if (job.simulation && name === UNSEND_NAME) throw new Error('Unsend blocked: simulation mode is enabled.');
    const template = name === LIST_NAME ? (job.readContextReady ? job.readTemplate : readTemplateFor(job)) : null;
    const friendlyName = template?.name || name;
    // Keep the Relay options required by this site version; change only
    // the cursor and page size of a previously validated request.
    const actualVariables = template ? { ...template.variables, after: variables.after, first: variables.first } : variables;
    const body = new URLSearchParams(template?.params);
    for (const [key, value] of Object.entries({
      __d: 'www', __user: '0', __a: '1', fb_dtsg: job.auth.fb_dtsg, lsd: job.auth.lsd,
      fb_api_caller_class: 'RelayModern', fb_api_req_friendly_name: friendlyName,
      server_timestamps: 'true', variables: JSON.stringify(actualVariables), doc_id: template?.docId || (name === LIST_NAME ? job.readDocument : null) || documents.get(name),
    })) body.set(key, value);
    const timeout = AbortSignal.timeout(job.options?.timeout ?? DEFAULT_OPTIONS.timeout);
    const response = await nativeFetch('/api/graphql', {
      method: 'POST', credentials: 'same-origin',
      signal: AbortSignal.any([job.controller.signal, timeout]),
      headers: { 'content-type': 'application/x-www-form-urlencoded',
        'x-csrftoken': job.auth.csrfToken, 'x-fb-lsd': job.auth.lsd,
        'x-ig-app-id': job.auth.appId, 'x-fb-friendly-name': friendlyName }, body,
    });
    diagnostics.lastGraphql = { operation: name === LIST_NAME ? 'read' : 'unsend', stage: job.phase || 'analysis',
      nativeTemplate: Boolean(template), sharedTemplate: Boolean(template?.borrowed), http: response.status };
    if (response.status === 429) {
      const retryHeader = response.headers?.get('Retry-After');
      const retryAfter = retryHeader ? (Number.isFinite(Number(retryHeader)) ? Number(retryHeader) * 1000 : Date.parse(retryHeader) - Date.now()) : 0;
      throw Object.assign(new Error('Instagram rate limit (429).'), { status: 429, retryAfter: Math.max(0, retryAfter || 0) });
    }
    if ([401, 403].includes(response.status)) throw new Error('Instagram rejected the session. Reload the page.');
    if (!response.ok) throw new Error(`Instagram returned HTTP ${response.status}. Operation stopped.`);
    let json;
    try { json = await response.json(); } catch { throw new Error('Unreadable API response. Success cannot be confirmed.'); }
    diagnostics.lastGraphql.shape = shape(json);
    diagnostics.lastGraphql.errorCodes = Array.isArray(json.errors)
      ? json.errors.slice(0, 5).map(error => ({ code: identifier(error.code),
        apiCode: identifier(error.extensions?.code), severity: ['ERROR', 'CRITICAL', 'WARNING'].includes(error.severity) ? error.severity : undefined,
        reason: ['missing_required_variable_value', 'invalid_doc_id', 'persisted_query_not_found'].find(reason => String(error.message || '').toLowerCase().includes(reason)) || 'unspecified' })) : [];
    // GraphQL can return an error inside an HTTP 200 response.
    if (json.errors?.length || json.error || json.status === 'fail' || !json.data) {
      throw new Error('Instagram rejected the GraphQL request. Technical details are available in Diagnostics.');
    }
    if (name === UNSEND_NAME) {
      diagnostics.lastGraphql.unsendAccepted = unsendAcceptance(json.data);
    }
    assertContext(job);
    if (template?.responsePath) {
      let thread = json.data;
      for (const key of template.responsePath) thread = thread?.[key];
      const matches = identifier(thread?.thread_fbid) === job.thread.threadFbid ||
        (thread?.thread_fbid == null && thread?.id === actualVariables.id);
      if (!thread?.slide_messages || !matches) {
        throw new Error('The read response does not match the starting conversation. Check Diagnostics.');
      }
      return { fetch__SlideThread: { as_ig_direct_thread: thread } };
    }
    return json.data;
  }

  function parsePage(data, userId) {
    const connection = data?.fetch__SlideThread?.as_ig_direct_thread?.slide_messages;
    if (!Array.isArray(connection?.edges) || !connection.page_info) {
      throw new Error('Unrecognized message format. Analysis stopped.');
    }
    const messages = [];
    for (const edge of connection.edges) {
      const node = edge?.node;
      if (!node || typeof node.message_id !== 'string') throw new Error('Unrecognized message identifier.');
      // igid uses the same identifier namespace as ds_user_id.
      // Do not directly compare sender_fbid with the Instagram user identifier.
      const sender = node.sender?.igid;
      if (sender == null && node.sender_fbid != null) {
        throw new Error('Sender identity cannot be verified on this Instagram version.');
      }
      if (String(sender) !== userId) continue;
      const payload = { content: node.content, content_type: node.content_type,
        voice_media: node.voice_media, audio: node.audio, attachments: node.attachments };
      const media = messageMedia(payload);
      const mediaShape = { content: shape(node.content), voice_media: shape(node.voice_media),
        audio: shape(node.audio), attachments: shape(node.attachments),
        imagesFound: media.filter(item => item.type === 'image').length,
        audiosFound: media.filter(item => item.type === 'audio').length };
      const summary = JSON.stringify(mediaShape);
      if (diagnostics.mediaContents.length < 24 && !diagnostics.mediaContents.includes(summary)) diagnostics.mediaContents.push(summary);
      messages.push({ id: node.message_id,
        date: Number(node.timestamp_ms) || 0,
        author: String(node.sender?.user_dict?.username || node.sender?.name || 'You'),
        avatar: profileImage(node.sender?.user_dict?.profile_pic_url),
        media,
        preview: String(node.text_body || node.content?.text_body || '') });
    }
    const info = connection.page_info;
    // Use the same pagination direction as unInsta: first / after.
    if (typeof info.has_next_page !== 'boolean' && typeof info.has_previous_page !== 'boolean') {
      throw new Error('Unrecognized pagination format.');
    }
    // first/after moves forward. has_previous_page may remain true on the last
    // page and must not override an explicit has_next_page: false.
    const more = typeof info.has_next_page === 'boolean' ? info.has_next_page : info.has_previous_page;
    if (more && (typeof info.end_cursor !== 'string' || !info.end_cursor)) throw new Error('Missing pagination cursor.');
    return { messages, cursor: more ? info.end_cursor : null };
  }

  function profileImage(value) {
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && /(^|\.)(cdninstagram\.com|fbcdn\.net|instagram\.com)$/.test(url.hostname)) return url.href;
    } catch {}
    return null;
  }

  function participantContact(thread, viewerId) {
    const participants = Array.isArray(thread.users) ? thread.users : Array.isArray(thread.usersWithoutViewer) ? thread.usersWithoutViewer : [];
    const users = participants.filter(user => {
      const id = identifier(user.igid ?? user.pk ?? user.id);
      return id && id !== viewerId && id !== identifier(thread.viewer_id) && id !== identifier(thread.viewer?.id);
    });
    if (!users.length) return null;
    if (thread.is_group || users.length > 1) {
      return { name: String(thread.thread_title || users.map(user => user.username || user.full_name || 'Participant').join(', ')),
        avatar: profileImage(thread.thread_image_url), group: true };
    }
    const user = users[0];
    return { name: String(user.username ? `@${user.username}` : user.full_name || 'Instagram user'),
      avatar: profileImage(user.profile_pic_url), group: false };
  }

  function reelLink(value) {
    try {
      let url = new URL(value, 'https://www.instagram.com');
      if (url.hostname === 'l.instagram.com' && url.searchParams.get('u')) url = new URL(url.searchParams.get('u'));
      if (url.protocol !== 'https:' || !['instagram.com', 'www.instagram.com'].includes(url.hostname)) return null;
      const path = url.pathname.match(/^\/reels?\/([A-Za-z0-9_-]+)\/?$/);
      return path ? `https://www.instagram.com/reel/${path[1]}/` : null;
    } catch { return null; }
  }

  function mediaAssetKey(source) {
    const url = new URL(source);
    // Signed CDN URLs and resized variants can refer to the same asset.
    // Preserve content-selecting parameters such as asset_id, id and v.
    for (const key of [...url.searchParams.keys()]) {
      if (/^_nc_/i.test(key) || ['oh', 'oe', 'stp', 'efg', 'ccb', 'ig_cache_key'].includes(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    const file = url.pathname.split('/').pop();
    const numericAsset = file?.match(/^(\d+_\d+_\d+)(?:_[a-z])?\.(?:jpe?g|png|webp|heic)$/i);
    return numericAsset ? `instagram-image:${numericAsset[1]}` : `${url.origin}${url.pathname}?${url.searchParams}`;
  }

  function messageMedia(content) {
    const media = [];
    const seen = new Map();
    function walk(value, hint = '', depth = 0, reel = null) {
      if (!value || depth > 12 || media.length >= 8) return;
      if (typeof value === 'string') {
        let url = profileImage(value);
        if (!url && /audio|voice/i.test(hint)) {
          try {
            const parsed = new URL(value);
            if (parsed.protocol === 'https:' && /(^|\.)fbsbx\.com$/.test(parsed.hostname)) url = parsed.href;
          } catch {}
        }
        const type = /audio|voice/i.test(hint) ? 'audio' : /image|photo|thumbnail|picture/i.test(hint) ? 'image' : null;
        if (url && type) {
          const key = `${type}:${mediaAssetKey(url)}`;
          const existing = seen.get(key);
          if (existing) {
            if (type === 'image' && reel && !existing.href) existing.href = reel;
          } else {
            const item = { type, url, ...(type === 'image' && reel ? { href: reel } : {}) };
            seen.set(key, item);
            media.push(item);
          }
        }
        return;
      }
      if (typeof value !== 'object') return;
      const target = reelLink(value.target_url) || reelLink(value.reel_url) || reelLink(value.href) || reel;
      const type = `${value.__typename || ''} ${value.mime_type || ''} ${value.content_type || ''} ${value.attachment_type || ''} ${typeof value.type === 'string' ? value.type : ''} ${value.media_type === 1 ? 'image' : ''}`;
      const context = /audio|voice/i.test(type) ? 'audio' : /image|photo/i.test(type) ? 'image' : hint;
      if (Array.isArray(value)) {
        // Keep one resolution from each list of media variants.
        const items = /candidate|version/i.test(hint) ? value.slice(0, 1) : value;
        for (const item of items) walk(item, context, depth + 1, target);
      } else {
        const hasOriginalImage = ['image_versions2', 'image_versions', 'image_url', 'display_url']
          .some(key => Boolean(value[key]));
        for (const [key, child] of Object.entries(value)) {
          if (['sender', 'user_dict', 'replied_to_message', 'waveform_data', 'text_body', 'xma_text_body', 'target_url', 'profile_pic_url'].includes(key)) continue;
          if (hasOriginalImage && /thumbnail|preview_image/i.test(key)) continue;
          const nextHint = /audio|voice/i.test(key) ? 'audio' : /image|photo|thumbnail|picture/i.test(key) ? 'image' : context;
          walk(child, `${nextHint} ${key}`, depth + 1, target);
        }
      }
    }
    walk(content);
    return media;
  }

  function profileUsername(href) {
    if (!href) return null;
    try {
      const url = new URL(href, location.origin);
      if (!['instagram.com', 'www.instagram.com'].includes(url.hostname) || url.protocol !== 'https:') return null;
      const username = url.pathname.match(/^\/([A-Za-z0-9._]{1,30})\/?$/)?.[1]?.toLowerCase();
      if (!username || ['direct', 'accounts', 'explore', 'reels', 'reel', 'stories', 'p', 'about', 'legal', 'developer'].includes(username)) return null;
      return username;
    } catch { return null; }
  }

  function conversationToolbar() {
    if (!currentThread()) return null;
    // The information icon has an outer circle, a small dot and a stem.
    // SVG geometry and accessibility roles do not depend on interface language.
    for (const svg of document.querySelectorAll('svg')) {
      const circles = [...svg.querySelectorAll('circle')];
      const outline = circles.some(circle => Number(circle.getAttribute('r')) >= 9 && Number(circle.getAttribute('r')) <= 12);
      const dot = circles.some(circle => Number(circle.getAttribute('r')) > 0 && Number(circle.getAttribute('r')) <= 2 && Number(circle.getAttribute('cy')) < 10);
      if (!outline || !dot || !svg.querySelector('line, polyline, path')) continue;
      const button = svg.closest('[role="button"], button');
      if (button?.getClientRects().length) return { button, container: button.parentElement };
    }
    // Alternative icon sets: identify the compact profile header and its actions.
    for (const heading of document.querySelectorAll('h1, h2, [role="heading"]')) {
      if (!heading.getClientRects().length || heading.getBoundingClientRect().top > 250) continue;
      let container = heading.parentElement;
      for (let depth = 0; container && depth < 4; depth++, container = container.parentElement) {
        const profile = [...container.querySelectorAll('a[href]')].find(link => profileUsername(link.getAttribute('href')));
        if (!profile) continue;
        const actions = [...container.querySelectorAll('button, [role="button"]')]
          .filter(button => button.querySelector('svg') && button.getClientRects().length);
        if (actions.length >= 2 && actions.length <= 6) return { button: actions[actions.length - 1], container };
      }
    }
    return null;
  }

  function profileFromHtml(author) {
    const username = author.trim().replace(/^@/, '').toLocaleLowerCase('en-US');
    const matches = [];
    function remember(image) {
      const source = profileImage(image?.currentSrc || image?.getAttribute('src') || image?.src);
      if (source) matches.push({ source, score: (image.complete && image.naturalWidth > 0 ? 2 : 0) + (image.getClientRects?.().length ? 1 : 0) });
    }
    // Match the profile URL, not translated image descriptions or CSS classes.
    for (const link of document.querySelectorAll('a[href]')) {
      if (profileUsername(link.getAttribute('href')) !== username) continue;
      const image = link.querySelector('img');
      remember(image);
    }
    return matches.sort((a, b) => b.score - a.score)[0]?.source || null;
  }

  function appendProfileImage(container, sources) {
    const urls = [...new Set(sources.filter(Boolean))];
    if (!urls.length) return;
    const image = document.createElement('img');
    image.alt = '';
    // Match Instagram image requests rather than stripping the referrer.
    image.referrerPolicy = 'origin-when-cross-origin';
    Object.assign(image.style, { position: 'absolute', inset: '0' });
    let index = 0;
    image.addEventListener('error', () => {
      if (++index < urls.length) image.src = urls[index];
      else image.remove();
    });
    container.style.position = 'relative';
    container.append(image);
    image.src = urls[0];
  }

  function unsendAcceptance(data) {
    if (!data || typeof data !== 'object') return null;
    if (Object.hasOwn(data, 'direct_unsend_message')) {
      return typeof data.direct_unsend_message === 'boolean' ? data.direct_unsend_message : null;
    }
    // Handle explicit success markers, never arbitrary non-null data objects.
    const results = Object.values(data).filter(value => value && typeof value === 'object');
    if (results.some(value => value.success === false || value.status === 'fail')) return false;
    if (results.some(value => value.success === true || value.status === 'ok')) return true;
    return null;
  }

  async function requestUnsend(message, job) {
    assertContext(job);
    if (job.simulation) return;
    for (let attempt = 1; attempt <= 5; attempt++) {
      assertContext(job);
      if (diagnostics.run) diagnostics.run.attempts++;
      try {
        const data = await graphql(UNSEND_NAME, {
          message_id: message.id, send_data: { thread_id: job.thread.threadId },
        }, job);
        const accepted = unsendAcceptance(data);
        if (accepted === false) throw new Error('Instagram rejected the unsend request.');
        if (accepted !== true) throw new Error('Unrecognized unsend result.');
        return;
      } catch (error) {
        assertContext(job); // Never retry after a stop request or an account change.
        diagnostics.retries.push({ attempt, outcome: attempt === 5 ? 'stopped' : 'retry',
          kind: ['TimeoutError', 'TypeError'].includes(error.name) ? error.name : 'API',
          http: diagnostics.lastGraphql?.http || null, errorCodes: diagnostics.lastGraphql?.errorCodes || [] });
        if (diagnostics.retries.length > 100) diagnostics.retries.shift();
        if (attempt === 5) throw new Error('Unsend stopped. Check Diagnostics.');
        const delay = Math.min(60000, Math.max(1000, job.options?.deleteDelay ?? DEFAULT_OPTIONS.deleteDelay) * 2 ** (attempt - 1));
        await wait(Math.max(delay, error.retryAfter || 0), job.controller.signal);
      }
    }
  }

  function selectTargets(messages, maximum = null) {
    // Unsend newest to oldest; prepending each completed request puts the
    // oldest processed message (the latest unsend) at the top of the activity.
    const ordered = [...messages].sort((a, b) => b.date - a.date);
    if (maximum == null) return ordered;
    if (!Number.isInteger(maximum) || maximum < 1) throw new Error('Invalid maximum message count.');
    return ordered.slice(0, maximum);
  }

  async function collect(job, progress, { countFirst = false, onPage } = {}) {
    const found = new Map();
    const discovered = [];
    const cursors = new Set();
    let cursor = null;
    let pages = 0;
    if (countFirst) progress(0, 0, { phase: 'count', total: null });
    do {
      const data = await graphql(LIST_NAME, {
        id: job.thread.threadFbid, first: 20, after: cursor, before: null, last: null,
        newer_than_message_id: null, older_than_message_id: null,
        __relay_internal__pv__IGDInitialMessagePageCountrelayprovider: 20,
        __relay_internal__pv__IGDEnableOffMsysPinnedMessagesQErelayprovider: false,
      }, job);
      const page = parsePage(data, job.auth.userId);
      pages++;
      if (countFirst) {
        // The API does not provide a reliable total: follow all cursors, then
        // analyze the cached pages without downloading them again.
        discovered.push(page.messages);
        progress(pages, 0, { phase: 'count', total: null });
      } else {
        for (const message of page.messages) found.set(message.id, message);
        progress(pages, found.size);
      }
      cursor = page.cursor;
      if (cursor) {
        if (cursors.has(cursor)) throw new Error('Pagination stalled: analysis is incomplete, so unsending is blocked.');
        cursors.add(cursor);
        const options = job.options || DEFAULT_OPTIONS;
        await wait(options.countDelay, job.controller.signal);
      }
    } while (cursor);
    if (countFirst) {
      progress(0, 0, { phase: 'analyze', total: pages });
      for (let index = 0; index < discovered.length; index++) {
        assertContext(job);
        const fresh = [];
        for (const message of discovered[index]) {
          if (!found.has(message.id)) fresh.push(message);
          found.set(message.id, message);
        }
        onPage?.(fresh);
        progress(index + 1, found.size, { phase: 'analyze', total: pages });
        // Let the browser render messages and progress updates.
        await wait(32, job.controller.signal);
      }
    }
    return [...found.values()];
  }

  function init() {
  const HOST_ID = 'instadmsweep-root';
  if (document.getElementById(HOST_ID)) return;

  const host = document.createElement('div');
  host.id = HOST_ID;
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host { display: inline-flex; align-items: center; justify-content: center;
        flex: 0 0 auto; font: 14px/1.5 system-ui, sans-serif; color: inherit; }
      * { box-sizing: border-box; }
      button { font: inherit; cursor: pointer; border: 0;
        padding: 0; background: transparent; color: inherit; }
      button:hover { opacity: .65; }
      button:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; border-radius: 4px; }
      #toggle { display: grid; place-items: center; width: 100%; height: 100%; min-width: 40px; min-height: 40px; }
      #close { width: 24px; height: 24px; font-size: 20px; }
      section { --line: rgb(var(--ig-elevated-separator, 54, 54, 54));
        --surface: rgb(var(--ig-secondary-background, 26, 26, 26));
        --muted: rgb(var(--ig-secondary-text, 150, 150, 150));
        position: fixed; top: var(--panel-top, 76px); left: var(--panel-left, auto); right: var(--panel-right, 16px);
        z-index: 2147483647; width: min(440px, calc(100vw - 32px));
        height: min(600px, calc(100dvh - var(--panel-top, 76px) - 16px));
        max-height: calc(100dvh - var(--panel-top, 76px) - 16px); overflow: hidden;
        display: flex; flex-direction: column;
        border: 1px solid var(--line); border-radius: 20px;
        background: rgb(var(--ig-primary-background, 18, 18, 18)); box-shadow: 0 16px 64px #0004; }
      [hidden] { display: none !important; }
      header { display: flex; flex-shrink: 0; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 16px 6px; }
      header { cursor: grab; touch-action: none; user-select: none; }
      header:active { cursor: grabbing; }
      h2 { font-size: 14px; line-height: 20px; letter-spacing: -.2px; margin: 0; color: rgb(var(--ig-primary-text, 245, 245, 245)); }
      p { margin: 14px 0 0; overflow-wrap: anywhere; }
      small { opacity: .65; }
      h2 small { font-size: 10px; font-weight: 400; margin-left: 4px; letter-spacing: 0; }
      .eyebrow { font-size: 10px; text-transform: uppercase; letter-spacing: 1.8px; color: var(--muted); margin: 0 0 4px; }
      .body { padding: 0 16px 14px; display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
      .body > * { flex-shrink: 0; }
      .body > .messages-shell { flex: 1 1 0; min-height: 0; position: relative; overflow: hidden; }
      #context { margin: 0; color: var(--muted); font-size: 12px; }
      .contact { display: flex; align-items: center; gap: 8px; min-width: 0; margin: 0; }
      #contact-avatar { width: 24px; height: 24px; flex-basis: 24px; font-size: 10px; }
      #contact-name { min-width: 0; font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .progress-card { padding: 10px 12px; margin-top: 8px; background: var(--surface); border-radius: 10px; }
      .progress-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; }
      .progress-heading #progress-label { flex: 1; min-width: 0; }
      #progress-label { font-weight: 600; }
      #progress-value { color: var(--muted); font-variant-numeric: tabular-nums; }
      progress { display: block; appearance: none; width: 100%; height: 3px; border: 0; border-radius: 10px;
        overflow: hidden; margin: 0; background: var(--line); accent-color: rgb(var(--ig-primary-text, 245, 245, 245)); }
      progress::-webkit-progress-bar { background: var(--line); border-radius: 10px; }
      progress::-webkit-progress-value { background: rgb(var(--ig-primary-text, 245, 245, 245)); border-radius: 10px; transition: width .2s ease; }
      progress::-moz-progress-bar { background: rgb(var(--ig-primary-text, 245, 245, 245)); }
      .progress-track { position: relative; height: 3px; margin-top: 6px; border-radius: 10px; background: var(--line); overflow: hidden; }
      .loading-marker { display: none; position: absolute; top: 0; left: -28%; width: 28%; height: 3px;
        border-radius: 2px; background: rgb(var(--ig-primary-text, 245, 245, 245)); pointer-events: none; }
      .progress-track[data-loading] progress { opacity: 0; }
      .progress-track[data-loading] .loading-marker { display: block; animation: loading 1.6s linear infinite; }
      @keyframes loading { from { left: -28%; } to { left: 100%; } }
      @media (prefers-reduced-motion: reduce) { .progress-track[data-loading] .loading-marker { animation: none; left: 36%; } }
      #status { white-space: pre-line; font-size: 11px; line-height: 1.4; color: var(--muted); margin-top: 6px; }
      #status:empty { display: none; }
      .list-heading { display: none; }
      .messages-shell { margin-top: 8px; }
      #message-count { color: var(--muted); font-weight: 400; }
      #empty { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: center; text-align: center; padding: 16px; border: 1px dashed var(--line); border-radius: 12px; color: var(--muted); overflow: auto; }
      #empty strong { display: block; color: inherit; margin-bottom: 6px; font-weight: 500; }
      #empty p { margin: 0; font-size: 12px; }
      .actions { display: flex; gap: 6px; margin-top: 5px; }
      .actions button { flex: 1; min-height: 25px; padding: 3px 8px; border: 1px solid var(--line); border-radius: 6px; font-weight: 600; font-size: 11px; }
      #unsend { background: rgb(var(--ig-primary-text, 245, 245, 245)); color: rgb(var(--ig-primary-background, 18, 18, 18)); border-color: transparent; }
      button:disabled { opacity: .35; cursor: default; }
      .settings { margin-top: 6px; max-height: min(230px, 35dvh); overflow-y: auto; overflow-x: hidden; scrollbar-gutter: stable; padding-right: 6px; min-width: 0; }
      .limit-label { display: flex; justify-content: space-between; align-items: center; font-size: 12px; }
      .limit-label span small { display: block; margin-top: 2px; color: var(--muted); opacity: 1; }
      .confirmation { display: flex; align-items: flex-start; gap: 8px; margin-top: 14px; font-size: 11px; color: var(--muted); }
      input[type="checkbox"] { accent-color: rgb(var(--ig-primary-text, 245, 245, 245)); margin: 2px 0 0; }
      input[type="number"] { width: 68px; padding: 8px; background: var(--surface);
        border: 1px solid var(--line); border-radius: 8px; color: inherit; font: inherit; }
      ol { position: absolute; inset: 0; list-style: none; padding: 0 4px 0 0; margin: 0; height: 100%; overflow-y: auto; overflow-x: hidden; scrollbar-gutter: stable; overscroll-behavior: contain; overflow-anchor: none; }
      details { margin-top: 6px; border-top: 1px solid var(--line); padding-top: 7px; }
      summary { cursor: pointer; font-size: 12px; font-weight: 600; }
      .option { display: grid; grid-template-columns: minmax(0, 1fr) 58px; align-items: center; gap: 8px; margin-top: 6px; font-size: 10px; line-height: 1.3; color: var(--muted); overflow-wrap: anywhere; }
      .option input { width: 58px; min-width: 0; max-width: 100%; padding: 4px 5px; height: 26px; border-radius: 5px; font-size: 10px; }
      #options > .confirmation { margin-top: 7px; gap: 6px; font-size: 10px; line-height: 1.3; }
      #simulation-label { align-items: center; gap: 5px; margin: 0; flex-shrink: 0; color: var(--muted); font-size: 10px; line-height: 16px; }
      #simulation-label input { width: 12px; height: 12px; margin: 0; }
      #follow { display: none; }
      .message { display: block; width: 100%; padding: 4px 0; }
      .message-content { border: 1px solid var(--line); border-radius: 8px; padding: 5px 8px; background: var(--surface); }
      .message-state { font-size: 10px; margin-top: 5px; color: var(--muted); }
      .message-media { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; margin-top: 6px; }
      .media-grid { display: grid; grid-template-columns: repeat(var(--columns, 1), minmax(0, 1fr)); align-items: start; gap: 4px; width: 100%; border-radius: 10px; overflow: hidden; }
      .media-grid.single { max-width: 180px; }
      .media-tile { position: relative; display: block; width: 100%; min-width: 0; padding: 0; overflow: hidden; cursor: zoom-in; text-align: left; }
      a.media-tile { cursor: pointer; }
      .media-tile img { display: block; width: 100%; max-width: 100%; height: auto; min-width: 0; object-fit: contain; object-position: left top; }
      .single img { width: auto; max-height: 128px; }
      .reel-badge { position: absolute; bottom: 6px; left: 6px; border-radius: 4px; padding: 2px 6px; background: #000a; color: white; font-size: 10px; }
      .message-media audio { display: block; width: 100%; max-width: 100%; height: 36px; }
      #image-viewer { border: 0; background: transparent; padding: 0; max-width: 96vw; max-height: 96dvh; overflow: visible; }
      #image-viewer::backdrop { background: #000d; }
      #large-image { display: block; max-width: 90vw; max-height: 85dvh; object-fit: contain; border-radius: 8px; }
      #viewer-close { position: absolute; top: -36px; right: 0; width: 32px; height: 32px; color: white; font-size: 26px; }
      .avatar { width: 28px; height: 28px; flex: 0 0 28px; border-radius: 50%; background: var(--surface); display: grid; place-items: center; font-weight: 600; font-size: 11px; overflow: hidden; }
      .avatar img { width: 100%; height: 100%; object-fit: cover; }
      .message-content { min-width: 0; flex: 1; }
      .message-content { display: grid; grid-template-columns: 24px minmax(0, 1fr); column-gap: 7px; width: 100%; }
      .message-content > .avatar { grid-column: 1; grid-row: 1 / span 4; width: 24px; height: 24px; }
      .message-content > :not(.avatar) { grid-column: 2; min-width: 0; }
      .message-meta { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
      .message-author { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      time { color: var(--muted); font-size: 10px; flex-shrink: 0; }
      .message-text { margin-top: 2px; font-size: 12px; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; }
      #more { width: 100%; padding: 10px; font-size: 12px; color: var(--muted); }
      .footer { margin-top: 6px; display: flex; justify-content: space-between; align-items: center; color: var(--muted); font-size: 9px; }
      #diagnostic { font-size: 10px; text-decoration: underline; text-underline-offset: 3px; }
    </style>
    <section id="panel" aria-labelledby="title" hidden>
      <header tabindex="0" aria-label="Move the window with the mouse or arrow keys" title="Drag to move · Double-click to reset">
        <div><h2 id="title">InstaDMSweep <small>0.9.2</small></h2></div>
        <button id="close" type="button" aria-label="Close panel">×</button>
      </header>
      <div class="body">
      <div class="contact"><div id="contact-avatar" class="avatar" aria-hidden="true">?</div><div id="contact-name">Instagram conversation</div></div>
      <p id="context" role="status" aria-live="polite"></p>
      <div class="progress-card">
        <div class="progress-heading"><span id="progress-label">Ready to start</span><label id="simulation-label" class="confirmation" title="Simulate unsends without deleting any messages"><input id="simulation" type="checkbox"> Simulation</label><span id="progress-value">—</span></div>
        <div id="progress-track" class="progress-track"><progress id="progress" max="100" value="0" aria-label="Analysis progress"></progress><span class="loading-marker" aria-hidden="true"></span></div>
        <p id="status" role="status" aria-live="polite"></p>
      </div>
      <div class="actions">
        <button id="unsend" type="button" disabled>Start</button>
        <button id="stop" type="button" disabled>Stop</button>
      </div>
      <div class="list-heading"><span>Unsend activity</span><span id="message-count">0 message</span></div>
      <div class="messages-shell">
        <div id="empty"><strong>Unsent messages will appear here</strong><p>Each message will appear in a card as it is processed.</p></div>
        <ol id="preview" aria-label="Unsent message activity" hidden></ol>
      </div>
      <p id="follow" hidden>Auto-follow · Latest activity first</p>
      <div class="settings">
      <details id="options"><summary>Options</summary>
        <label class="confirmation"><input id="limited" type="checkbox"> Limit messages</label>
        <label class="option">Message limit<input id="limit" type="number" min="1" step="1" value="100" disabled></label>
        <label class="option">Page delay (s)<input id="count-delay" type="number" min="0" max="60" step="0.1" value="0.5"></label>
        <label class="option">Unsend delay (s)<input id="delete-delay" type="number" min="0" max="60" step="0.1" value="1.5"></label>
        <label class="option">API timeout (s)<input id="api-timeout" type="number" min="1" max="120" step="1" value="30"></label>
        <label class="option">Activity cards<input id="feed-limit" type="number" min="10" max="1000" step="1" value="100"></label>
      <details id="diagnostic"><summary>Diagnostics</summary>
      <textarea id="report" aria-label="Diagnostics without message content or identifiers" readonly hidden style="width:100%;height:180px;margin-top:12px;background:transparent;color:inherit"></textarea>
      </details>
      </details>
      </div>
      <div class="footer"><span>Local processing · Instagram session</span></div>
      </div>
    </section>
    <dialog id="image-viewer" aria-label="Full-size image">
      <button id="viewer-close" type="button" aria-label="Close image">×</button>
      <img id="large-image" alt="Full-size message image">
    </dialog>
    <button id="toggle" type="button" aria-label="Open InstaDMSweep" title="Open InstaDMSweep" aria-expanded="false" aria-controls="panel">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
        <path d="M3 6h18M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7M14 10v7" />
      </svg>
    </button>
  `;

  const panel = root.getElementById('panel');
  const toggle = root.getElementById('toggle');
  const context = root.getElementById('context');
  let contactSignature = '';
  function currentContact() {
    const thread = threads.get(currentThread());
    const known = thread && contacts.get(thread.threadFbid);
    if (known) return { ...known, avatar: (!known.group && profileFromHtml(known.name)) || known.avatar, avatarFallback: known.avatar };
    let container = conversationToolbar()?.container;
    for (let depth = 0; container && depth < 4; depth++, container = container.parentElement) {
      const heading = container.querySelector('h2');
      const link = [...container.querySelectorAll('a[href]')].find(link => profileUsername(link.getAttribute('href')));
      if (!heading || !link) continue;
      const username = profileUsername(link.getAttribute('href'));
      const image = link.querySelector('img');
      return { name: username ? `@${username}` : heading.textContent.trim(),
        avatar: profileImage(image?.currentSrc || image?.getAttribute('src')), group: false };
    }
    return { name: 'Instagram conversation', avatar: null, group: false };
  }
  function renderContact() {
    const contact = activeJob?.contact || currentContact();
    const signature = JSON.stringify([contact, Boolean(activeJob)]);
    if (signature === contactSignature) return;
    contactSignature = signature;
    root.getElementById('contact-name').textContent = contact.name;
    root.querySelector('.contact').title = `${contact.name} · ${activeJob ? 'Processing this conversation · Identity locked' : 'Current conversation'}`;
    const avatar = root.getElementById('contact-avatar');
    avatar.replaceChildren();
    avatar.textContent = contact.name.replace(/^@/, '').slice(0, 1).toLocaleUpperCase('en-US') || '?';
    appendProfileImage(avatar, [contact.avatar, contact.avatarFallback]);
  }
  const imageViewer = root.getElementById('image-viewer');
  const largeImage = root.getElementById('large-image');
  function closeImage() { imageViewer.close(); largeImage.removeAttribute('src'); }
  root.getElementById('viewer-close').addEventListener('click', closeImage);
  imageViewer.addEventListener('cancel', () => largeImage.removeAttribute('src'));
  imageViewer.addEventListener('click', event => { if (event.target === imageViewer) closeImage(); });
  const status = root.getElementById('status');
  const unsendButton = root.getElementById('unsend');
  const stopButton = root.getElementById('stop');
  const simulation = root.getElementById('simulation');
  const optionInputs = ['count-delay', 'delete-delay', 'api-timeout', 'feed-limit'].map(id => root.getElementById(id));
  function readOptions() {
    if (optionInputs.some(input => !input.value.trim())) throw new Error('Fill in all options.');
    return validateOptions({ countDelay: Number(optionInputs[0].value) * 1000,
      deleteDelay: Number(optionInputs[1].value) * 1000,
      timeout: Number(optionInputs[2].value) * 1000, feedLimit: Number(optionInputs[3].value) });
  }
  const limit = root.getElementById('limit');
  const limited = root.getElementById('limited');
  const preview = root.getElementById('preview');
  const progressBar = root.getElementById('progress');
  const progressLabel = root.getElementById('progress-label');
  const progressValue = root.getElementById('progress-value');
  const messageCount = root.getElementById('message-count');
  const empty = root.getElementById('empty');
  let visibleMessages = [];
  let renderedCount = 0;
  let autoFollow = true;
  const follow = root.getElementById('follow');
  preview.addEventListener('scroll', () => {
    autoFollow = preview.scrollTop <= 4;
    follow.textContent = autoFollow ? 'Auto-follow · Latest activity first'
      : 'Browsing history · Scroll to the top to resume auto-follow';
  }, { passive: true });

  function setProgress(label, done, total, detail) {
    root.getElementById('progress-track').toggleAttribute('data-loading', total == null);
    progressLabel.textContent = label;
    progressValue.textContent = detail || (total ? `${Math.round(done / total * 100)} %` : '…');
    if (total == null) progressBar.removeAttribute('value');
    else {
      progressBar.max = Math.max(total, 1);
      progressBar.value = done;
    }
  }

  function renderMore() {
    const anchor = [...preview.children].find(item => item.getBoundingClientRect().bottom > preview.getBoundingClientRect().top);
    const anchorTop = anchor?.getBoundingClientRect().top;
    const oldScroll = preview.scrollTop;
    const batch = visibleMessages.slice(renderedCount, renderedCount + 50);
    const fragment = document.createDocumentFragment();
    for (const message of batch) {
      const item = document.createElement('li');
      item.className = 'message';
      item.dataset.messageId = message.id;
      const avatar = document.createElement('div');
      avatar.className = 'avatar';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = message.author.slice(0, 1).toLocaleUpperCase('en-US');
      appendProfileImage(avatar, [profileFromHtml(message.author), message.avatar]);
      const content = document.createElement('div');
      content.className = 'message-content';
      const meta = document.createElement('div');
      meta.className = 'message-meta';
      const author = document.createElement('span');
      author.className = 'message-author';
      author.textContent = message.author;
      const time = document.createElement('time');
      if (message.date && Number.isFinite(new Date(message.date).getTime())) {
        time.dateTime = new Date(message.date).toISOString();
        time.textContent = new Date(message.date).toLocaleString('en-US', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      } else time.textContent = 'Unknown date';
      const text = document.createElement('p');
      text.className = 'message-text';
      text.textContent = message.preview || (message.media?.length ? '' : 'Preview unavailable');
      const delivery = document.createElement('div');
      delivery.className = 'message-state';
      delivery.hidden = true;
      delivery.textContent = message.simulated ? 'Simulated · Nothing deleted' : 'Unsend accepted';
      meta.append(author, time);
      content.append(avatar, meta);
      if (text.textContent) content.append(text);
      content.append(delivery);
      if (message.media?.length) {
        const mediaContainer = document.createElement('div');
        mediaContainer.className = 'message-media';
        const imageCount = message.media.filter(media => media.type === 'image').length;
        const grid = document.createElement('div');
        grid.className = imageCount === 1 ? 'media-grid single' : 'media-grid';
        grid.style.setProperty('--columns', String(Math.min(imageCount, 3)));
        if (imageCount) mediaContainer.append(grid);
        for (const media of message.media) {
          const element = document.createElement(media.type === 'audio' ? 'audio' : 'img');
          if (media.type === 'audio') { element.controls = true; element.preload = 'metadata'; element.setAttribute('aria-label', 'Voice message'); }
          else { element.alt = 'Message image'; element.loading = 'lazy'; element.referrerPolicy = 'no-referrer'; }
          element.src = media.url;
          element.addEventListener('load', () => { if (autoFollow) preview.scrollTop = 0; }, { once: true });
          element.addEventListener('error', () => {
            const unavailable = document.createElement('span');
            unavailable.className = 'message-state';
            unavailable.textContent = media.type === 'audio' ? 'Audio unavailable' : 'Image unavailable';
            element.replaceWith(unavailable);
          }, { once: true });
          if (media.type === 'audio') mediaContainer.append(element);
          else {
            const href = reelLink(media.href);
            const tile = document.createElement(href ? 'a' : 'button');
            tile.className = 'media-tile';
            if (href) {
              tile.href = href;
              tile.target = '_blank';
              tile.rel = 'noopener noreferrer';
              tile.setAttribute('aria-label', 'Open reel on Instagram');
              const badge = document.createElement('span');
              badge.className = 'reel-badge';
              badge.textContent = '▶ Reel';
              tile.append(badge);
            } else {
              tile.type = 'button';
              tile.setAttribute('aria-label', 'Enlarge image');
              tile.addEventListener('click', () => {
                largeImage.src = media.url;
                if (!imageViewer.open) imageViewer.showModal();
              });
            }
            tile.prepend(element);
            grid.append(tile);
          }
        }
        content.insertBefore(mediaContainer, delivery);
      }
      item.append(content);
      fragment.append(item);
    }
    preview.prepend(fragment);
    const maximum = activeJob?.options?.feedLimit || DEFAULT_OPTIONS.feedLimit;
    while (preview.children.length > maximum) preview.lastElementChild.remove();
    if (autoFollow) preview.scrollTop = 0;
    else if (anchor?.isConnected) preview.scrollTop = oldScroll + anchor.getBoundingClientRect().top - anchorTop;
    else preview.scrollTop = oldScroll;
    renderedCount += batch.length;
    messageCount.textContent = `${visibleMessages.length} message${visibleMessages.length === 1 ? '' : 's'}`;
    empty.hidden = visibleMessages.length > 0;
    preview.hidden = visibleMessages.length === 0;
    follow.hidden = visibleMessages.length === 0;
  }
  root.getElementById('diagnostic').addEventListener('toggle', event => {
    if (!event.currentTarget.open) return;
    const report = root.getElementById('report');
    report.hidden = false;
    report.value = diagnosticReport();
    report.focus();
    report.select();
  });
  root.getElementById('report').addEventListener('copy', event => {
    if (!event.clipboardData) return;
    const report = event.currentTarget;
    report.value = diagnosticReport();
    event.clipboardData.setData('text/plain', report.value);
    event.preventDefault();
    report.select();
  });
  let activeJob = null;
  let analysis = null;
  let route = currentThread();

  function refreshControls() {
    const busy = Boolean(activeJob);
    stopButton.disabled = !busy;
    simulation.disabled = busy;
    for (const input of optionInputs) input.disabled = busy;
    unsendButton.textContent = 'Start';
    limited.disabled = busy;
    limit.disabled = busy || !limited.checked;
    const count = Number(limit.value);
    unsendButton.disabled = busy || !currentThread() ||
      (limited.checked && (!Number.isInteger(count) || count < 1));
  }

  function clearAnalysis({ keepFeed = false } = {}) {
    analysis = null;
    if (keepFeed) { refreshControls(); return; }
    preview.replaceChildren();
    preview.hidden = true;
    visibleMessages = [];
    renderedCount = 0;
    autoFollow = true;
    follow.hidden = true;
    preview.scrollTop = 0;
    empty.hidden = false;
    messageCount.textContent = '0 message';
    refreshControls();
  }

  async function run(operation, seed) {
    if (activeJob) return;
    let job;
    try {
      diagnostics.run = null;
      const options = readOptions();
      diagnostics.lastGraphql = null;
      diagnostics.retries = [];
      const simulated = simulation.checked;
      diagnostics.run = { active: true, simulation: simulated, stage: 'session', found: 0,
        targets: 0, accepted: 0, attempts: 0, outcome: 'running' };
      const controller = new AbortController();
      let contact = currentContact();
      activeJob = { controller, options, simulation: simulated, contact };
      renderContact();
      refreshControls();
      status.textContent = 'Detecting conversation…';
      setProgress('Connecting to conversation', 0, null);
      const session = await readSession(controller.signal, options.timeout);
      if (contact.name === 'Instagram conversation' && contacts.has(session.thread.threadFbid)) {
        contact = currentContact();
        activeJob.contact = contact;
        renderContact();
      }
      if (seed && (seed.urlId !== currentThread() || seed.auth.userId !== session.auth.userId ||
        seed.thread.threadFbid !== session.thread.threadFbid)) {
        throw new Error('Analysis is outdated. Start again.');
      }
      job = { ...session, urlId: currentThread(), controller, options, simulation: simulated, contact };
      activeJob = job;
      refreshControls();
      await prepareReadContext(job);
      await operation(job);
      diagnostics.run.outcome = 'complete';
    } catch (error) {
      if (diagnostics.run) diagnostics.run.outcome = error.name === 'AbortError' ? 'stopped' : 'error';
      clearAnalysis({ keepFeed: Boolean(job && cookie('ds_user_id') === job.auth.userId) });
      setProgress(error.name === 'AbortError' ? 'Stopped' : 'Operation stopped', 0, 100, '—');
      status.textContent = error.name === 'AbortError'
        ? ''
        : error.name === 'TimeoutError'
          ? 'API request timed out. Start again to check the remaining messages.'
          : error.message;
    } finally {
      if (diagnostics.run) diagnostics.run.active = false;
      activeJob = null;
      renderContact();
      refreshControls();
    }
  }

  async function analyze(job) {
    diagnostics.run.stage = 'analysis';
    clearAnalysis();
    status.textContent = 'Analyzing conversation…';
    const messages = await collect(job, (pages, count, phase) => {
      if (phase.phase === 'count') {
        setProgress('1 · Counting pages', 0, null, `${pages} page${pages === 1 ? '' : 's'} found`);
        status.textContent = 'Scanning the history to determine the total number of pages.';
      } else {
        setProgress('2 · Analyzing messages', pages, phase.total, `${pages}/${phase.total} pages · ${Math.round(pages / phase.total * 100)} %`);
        status.textContent = `${count} of your messages found. Processing cached pages.`;
      }
    }, { countFirst: true });
    analysis = { ...job, messages };
    diagnostics.run.found = messages.length;
    messageCount.textContent = `${messages.length} found`;
    setProgress('Analysis complete', 1, 1, '100 %');
    status.textContent = `Analysis complete: ${messages.length} of your messages.`;
    return messages;
  }

  unsendButton.addEventListener('click', () => {
    if (unsendButton.disabled) return;
    const maximum = limited.checked ? Number(limit.value) : null;
    if (!simulation.checked) {
      const scope = maximum == null ? 'all your messages' : `up to ${maximum} of your messages, newest first`;
      if (!window.confirm(`Permanently unsend ${scope} from this conversation for all participants?`)) return;
    }
    run(async job => {
      const messages = await analyze(job);
      const targets = selectTargets(messages, maximum);
      diagnostics.run.targets = targets.length;
      if (!targets.length) {
        setProgress('Done', 1, 1, '0 message');
        status.textContent = 'None of your messages need to be unsent.';
        return;
      }
      job.phase = 'unsend';
      diagnostics.run.stage = job.simulation ? 'simulation' : 'unsend';
      let accepted = 0;
      for (const message of targets) {
        assertContext(job);
        status.textContent = '';
        setProgress(job.simulation ? 'Simulating unsends' : 'Unsending messages', accepted, targets.length,
          `${accepted}/${targets.length} · ${Math.round(accepted / targets.length * 100)} %`);
        await requestUnsend(message, job);
        accepted++;
        diagnostics.run.accepted = accepted;
        visibleMessages.push({ ...message, simulated: job.simulation });
        renderMore();
        setProgress(job.simulation ? 'Simulating unsends' : 'Unsending messages', accepted, targets.length,
          `${accepted}/${targets.length} · ${Math.round(accepted / targets.length * 100)} %`);
        if (accepted < targets.length) await wait(job.options.deleteDelay, job.controller.signal);
      }
      if (job.simulation) {
        setProgress('Simulation complete', 1, 1, `${accepted} simulated`);
        status.textContent = `${accepted} unsends simulated. No messages were deleted.`;
        return;
      }
      setProgress(`Unsend complete · ${accepted} unsend requests accepted`, 1, 1, `${accepted}/${targets.length}`);
      status.textContent = '';
    });
  });
  stopButton.addEventListener('click', () => activeJob?.controller.abort());
  simulation.addEventListener('change', refreshControls);
  limit.addEventListener('input', refreshControls);
  limited.addEventListener('change', refreshControls);

  let moved = false;
  let dragging = null;
  const handle = root.querySelector('header');

  function movePanel(left, top, height = panel.offsetHeight) {
    const width = panel.offsetWidth;
    host.style.setProperty('--panel-left', `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`);
    host.style.setProperty('--panel-top', `${Math.max(8, Math.min(top, window.innerHeight - Math.min(height, window.innerHeight - 16) - 8))}px`);
    host.style.setProperty('--panel-right', 'auto');
    moved = true;
  }
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button')) return;
    const rect = panel.getBoundingClientRect();
    dragging = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, height: rect.height, pointer: event.pointerId };
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener('pointermove', event => {
    if (!dragging || event.pointerId !== dragging.pointer) return;
    movePanel(dragging.left + event.clientX - dragging.x, dragging.top + event.clientY - dragging.y, dragging.height);
  });
  const endDrag = () => { dragging = null; };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('lostpointercapture', endDrag);
  handle.addEventListener('dblclick', event => {
    if (event.target.closest('button')) return;
    moved = false;
    host.style.removeProperty('--panel-left');
    host.style.removeProperty('--panel-right');
    host.style.setProperty('--panel-top', `${host.getBoundingClientRect().bottom + 12}px`);
  });
  handle.addEventListener('keydown', event => {
    if (event.target !== handle || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const rect = panel.getBoundingClientRect();
    movePanel(rect.left + (event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0),
      rect.top + (event.key === 'ArrowUp' ? -16 : event.key === 'ArrowDown' ? 16 : 0));
  });
  window.addEventListener('resize', () => {
    if (!moved || panel.hidden) return;
    const rect = panel.getBoundingClientRect();
    movePanel(rect.left, rect.top);
  });

  function setOpen(open) {
    if (!moved) host.style.setProperty('--panel-top', `${host.getBoundingClientRect().bottom + 12}px`);
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) root.getElementById('close').focus();
    else toggle.focus();
  }

  function updateContext() {
    if (route !== currentThread()) {
      route = currentThread();
      if (!activeJob) {
        clearAnalysis();
        status.textContent = '';
        setProgress('Ready to start', 0, 100, '—');
      }
    }
    if (activeJob?.auth && cookie('ds_user_id') !== activeJob.auth.userId) activeJob.controller.abort();
    if (analysis && cookie('ds_user_id') !== analysis.auth.userId) clearAnalysis();
    const conversation = location.pathname.match(/^\/direct\/t\/([^/]+)\/?$/);
    const message = activeJob?.urlId && activeJob.urlId !== currentThread()
      ? 'Processing · Original conversation'
      : conversation
      ? 'Current conversation · Your messages only'
      : 'Open an Instagram Direct conversation to start.';
    if (context.textContent !== message) context.textContent = message;
    context.hidden = Boolean(conversation || activeJob);
    renderContact();
    mountInToolbar();
    refreshControls();
  }

  function mountInToolbar() {
    const reference = conversationToolbar()?.button;
    if (!reference || !reference.getClientRects().length) {
      if (activeJob) {
        if (host.parentElement !== document.body) document.body.append(host);
        Object.assign(host.style, { position: 'fixed', top: '16px', right: '16px', zIndex: '2147483647', width: '44px', height: '44px' });
        return;
      }
      host.remove();
      panel.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
      return;
    }
    const bounds = reference.getBoundingClientRect();
    for (const property of ['position', 'top', 'right', 'z-index']) host.style.removeProperty(property);
    host.style.width = `${bounds.width}px`;
    host.style.height = `${bounds.height}px`;
    host.style.color = getComputedStyle(reference).color;
    if (host.parentElement !== reference.parentElement || reference.nextElementSibling !== host) {
      reference.after(host);
    }
  }

  toggle.addEventListener('click', () => setOpen(panel.hidden));
  root.getElementById('close').addEventListener('click', () => setOpen(false));
  root.addEventListener('keydown', (event) => {
    if (imageViewer.open) return;
    if (event.key === 'Escape' && !panel.hidden) setOpen(false);
  });

  updateContext();
  // Instagram navigates without reloading the page; observe the URL here.
  window.setInterval(updateContext, 1000);
  window.addEventListener('pagehide', () => activeJob?.controller.abort());
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else init();
})();
