'use strict';

const ATLAS_API_BASE = 'https://cloud.mongodb.com/api/atlas/v2';
const ATLAS_OAUTH_TOKEN_URL = 'https://cloud.mongodb.com/api/oauth/token';

function toBase64(str) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'utf8').toString('base64');
  }
  throw new Error('Base64 encoding unavailable in runtime');
}

function parseJsonBody(response) {
  const txt = response && response.body && typeof response.body.text === 'function'
    ? response.body.text()
    : (typeof response.body === 'string' ? response.body : '');
  if (!txt) return {};
  try {
    return JSON.parse(txt);
  } catch (e) {
    return { raw: txt };
  }
}

function createAtlasApiClient(opts) {
  const http = opts.http;
  const orgId = opts.orgId;
  const apiVersion = opts.apiVersion || '2025-03-12';
  const pageSize = opts.pageSize || 100;
  const acceptHeader = 'application/vnd.atlas.' + apiVersion + '+json';

  let resolvedAuthMode = opts.authMode || 'auto';
  if (resolvedAuthMode === 'auto') {
    if (opts.clientId && opts.clientSecret) {
      resolvedAuthMode = 'oauth';
    } else if (opts.publicKey && opts.privateKey) {
      resolvedAuthMode = 'digest';
    } else {
      throw new Error('No Atlas API credentials configured. Set Service Account (ATLAS_CLIENT_ID/ATLAS_CLIENT_SECRET) or API Key (ATLAS_PUBLIC_KEY/ATLAS_PRIVATE_KEY).');
    }
  }

  let cachedToken = null;

  async function getAccessToken() {
    if (cachedToken) return cachedToken;
    const basic = toBase64(opts.clientId + ':' + opts.clientSecret);
    const resp = await http.post({
      url: ATLAS_OAUTH_TOKEN_URL,
      headers: {
        Authorization: ['Basic ' + basic],
        'Content-Type': ['application/x-www-form-urlencoded']
      },
      body: 'grant_type=client_credentials'
    });
    const data = parseJsonBody(resp);
    if (resp.statusCode >= 400 || !data.access_token) {
      throw new Error('OAuth2 token request failed (' + resp.statusCode + '): ' + (data.error_description || data.error || 'unknown error'));
    }
    cachedToken = data.access_token;
    return cachedToken;
  }

  async function request(method, path, bodyObj) {
    const url = ATLAS_API_BASE + path;
    const req = {
      url: url,
      headers: {
        Accept: [acceptHeader],
        'Content-Type': ['application/json']
      }
    };

    if (resolvedAuthMode === 'oauth') {
      const token = await getAccessToken();
      req.headers.Authorization = ['Bearer ' + token];
    } else {
      req.digestAuth = true;
      req.username = opts.publicKey;
      req.password = opts.privateKey;
    }

    if (bodyObj !== undefined) {
      // Serialize ourselves. Atlas Functions' encodeBodyAsJSON uses Extended JSON, which turns
      // every JS number into {"$numberDouble": "7"}; the Admin API rejects that (live test, 2026-12-11).
      req.body = JSON.stringify(bodyObj);
    }

    const fn = method === 'GET' ? http.get : (method === 'PATCH' ? http.patch : http.post);
    const resp = await fn.call(http, req);
    const data = parseJsonBody(resp);

    if (resp.statusCode === 403) {
      throw new Error(
        'Atlas Admin API returned 403 Forbidden for ' + method + ' ' + path +
        '. Check Service Account/API Key permissions and ensure Atlas Functions outbound IPs are on the API Access List.'
      );
    }
    if (resp.statusCode >= 400) {
      const detail = data.detail || data.reason || data.errorCode || JSON.stringify(data);
      throw new Error('Atlas Admin API error (' + resp.statusCode + ') on ' + method + ' ' + path + ': ' + detail);
    }
    return data;
  }

  async function paginate(path) {
    const all = [];
    let pageNum = 1;
    const sep = path.indexOf('?') === -1 ? '?' : '&';
    while (true) {
      const data = await request('GET', path + sep + 'itemsPerPage=' + pageSize + '&pageNum=' + pageNum);
      const results = Array.isArray(data.results) ? data.results : [];
      for (let i = 0; i < results.length; i++) all.push(results[i]);
      const total = typeof data.totalCount === 'number' ? data.totalCount : all.length;
      if (results.length === 0 || all.length >= total) break;
      pageNum += 1;
    }
    return all;
  }

  return {
    listProjects: function () {
      return paginate('/orgs/' + orgId + '/groups');
    },
    listClusters: function (projectId) {
      return paginate('/groups/' + projectId + '/clusters');
    },
    patchCluster: function (projectId, clusterName, payload) {
      return request('PATCH', '/groups/' + projectId + '/clusters/' + encodeURIComponent(clusterName), payload);
    },
    getSearchDeployment: function (projectId, clusterName) {
      return request('GET', '/groups/' + projectId + '/clusters/' + encodeURIComponent(clusterName) + '/search/deployment');
    },
    patchSearchDeployment: function (projectId, clusterName, payload) {
      return request('PATCH', '/groups/' + projectId + '/clusters/' + encodeURIComponent(clusterName) + '/search/deployment', payload);
    }
  };
}

module.exports = {
  createAtlasApiClient
};
