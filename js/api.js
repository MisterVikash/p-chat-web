/** REST client for the Pixel Chat server. One place that knows the API shape. */

export class ApiError extends Error {
  constructor(code, message, status, details) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export class Api {
  constructor(baseUrl) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.token = null;
  }

  setToken(token) {
    this.token = token || null;
  }

  async request(path, { method = 'GET', body, auth = true } = {}) {
    const headers = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (auth && this.token) headers.authorization = `Bearer ${this.token}`;

    let response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new ApiError('NETWORK', 'The server could not be reached. Check the connection.', 0);
    }

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (!response.ok) {
      const code = (data && (data.code || data.error)) || `HTTP_${response.status}`;
      const message = (data && data.message) || `Request failed (${response.status})`;
      const error = new ApiError(code, message, response.status, data && data.details);
      // A suspended account gets one answer from every route. Tell the page once,
      // from wherever it happens, so the app closes instead of showing a dozen
      // "could not be loaded" lines.
      const suspendedUntil = error.details && Number(error.details.suspendedUntil);
      if (response.status === 403 && suspendedUntil) {
        if (typeof window.__pchatSuspended === 'function') {
          window.__pchatSuspended(suspendedUntil);
        }
      }
      throw error;
    }
    return data;
  }

  meta() {
    return this.request('/api/v1/meta', { auth: false });
  }

  // --- Home tab ----------------------------------------------------------

  // Named whoAmI, not me(): the class already has a me() that returns the
  // account and its profile, and a second method of the same name would
  // silently replace it.
  whoAmI() {
    return this.request('/api/v1/me');
  }

  listAnnouncements() {
    return this.request('/api/v1/announcements');
  }

  createAnnouncement({ title, message }) {
    return this.request('/api/v1/announcements', { method: 'POST', body: { title, message } });
  }

  createReport({ targetAccountId, scope, messageId, groupId, context }) {
    return this.request('/api/v1/reports', {
      method: 'POST',
      body: {
        targetAccountId,
        scope,
        messageId: messageId || null,
        groupId: groupId || null,
        context: context || '',
      },
    });
  }

  registerPush(token) {
    return this.request('/api/v1/push/register', {
      method: 'POST',
      body: { token, platform: 'web' },
    });
  }

  unregisterPush(token) {
    return this.request('/api/v1/push/register', {
      method: 'DELETE',
      body: { token },
    });
  }

  myReports() {
    return this.request('/api/v1/reports/mine');
  }

  listGroups() {
    return this.request('/api/v1/groups');
  }

  createGroup({ name, members, visibility }) {
    return this.request('/api/v1/groups', {
      method: 'POST',
      body: { name, members, visibility: visibility || 'private' },
    });
  }

  /** Public groups anyone may ask to join. */
  listPublicGroups() {
    return this.request('/api/v1/groups/public');
  }

  requestToJoin(groupId) {
    return this.request(`/api/v1/groups/${groupId}/join-request`, { method: 'POST' });
  }

  joinRequests(groupId) {
    return this.request(`/api/v1/groups/${groupId}/join-requests`);
  }

  answerJoinRequest(groupId, accountId, accept) {
    return this.request(
      `/api/v1/groups/${groupId}/join-requests/${accountId}/${accept ? 'approve' : 'reject'}`,
      { method: 'POST' },
    );
  }

  /** What an invite link is for. Works without signing in: the code is the secret. */
  inviteInfo(code) {
    return this.request(`/api/v1/groups/invite/${encodeURIComponent(code)}`, { auth: false });
  }

  joinByInvite(code) {
    return this.request(`/api/v1/groups/invite/${encodeURIComponent(code)}/join`, {
      method: 'POST',
    });
  }

  rotateInviteCode(groupId) {
    return this.request(`/api/v1/groups/${groupId}/invite-code`, { method: 'POST' });
  }

  getGroup(groupId) {
    return this.request(`/api/v1/groups/${groupId}`);
  }

  updateGroup(groupId, patch) {
    return this.request(`/api/v1/groups/${groupId}`, { method: 'PATCH', body: patch });
  }

  groupMessages(groupId, since = 0) {
    return this.request(`/api/v1/groups/${groupId}/messages?since=${Number(since) || 0}`);
  }

  postGroupMessage(groupId, { iv, ciphertext }) {
    return this.request(`/api/v1/groups/${groupId}/messages`, {
      method: 'POST',
      body: { iv, ciphertext },
    });
  }

  adminAccounts() {
    return this.request('/api/v1/admin/accounts');
  }

  adminBan(accountId) {
    return this.request(`/api/v1/admin/accounts/${accountId}/ban`, { method: 'POST' });
  }

  adminUnban(accountId) {
    return this.request(`/api/v1/admin/accounts/${accountId}/unban`, { method: 'POST' });
  }

  adminVerify(accountId) {
    return this.request(`/api/v1/admin/accounts/${accountId}/verify`, { method: 'POST' });
  }

  adminUnverify(accountId) {
    return this.request(`/api/v1/admin/accounts/${accountId}/unverify`, { method: 'POST' });
  }

  adminSuspend(accountId, until) {
    return this.request(`/api/v1/admin/accounts/${accountId}/suspend`, {
      method: 'POST',
      body: { until },
    });
  }

  adminUnsuspend(accountId) {
    return this.request(`/api/v1/admin/accounts/${accountId}/unsuspend`, { method: 'POST' });
  }

  adminDeleteGroup(groupId) {
    return this.request(`/api/v1/admin/groups/${groupId}`, { method: 'DELETE' });
  }

  adminDeleteAccount(accountId) {
    return this.request(`/api/v1/admin/accounts/${accountId}`, { method: 'DELETE' });
  }

  listBlocks() {
    return this.request('/api/v1/blocks');
  }

  blockPeer(targetAccountId) {
    return this.request('/api/v1/blocks', { method: 'POST', body: { targetAccountId } });
  }

  unblockPeer(targetAccountId) {
    return this.request(`/api/v1/blocks/${targetAccountId}`, { method: 'DELETE' });
  }

  allReports() {
    return this.request('/api/v1/reports');
  }

  setReportStatus(reportId, status) {
    return this.request(`/api/v1/reports/${reportId}`, { method: 'PATCH', body: { status } });
  }

  // --- login -------------------------------------------------------------

  registerLegacy({ accountId, deviceId, identityKey, signedPreKey, oneTimePreKeys }) {
    return this.request('/api/v1/auth/register', {
      method: 'POST',
      auth: false,
      body: { accountId, deviceId, identityKey, signedPreKey, oneTimePreKeys },
    });
  }

  tokenChallenge({ accountId, deviceId, timestamp, signature }) {
    return this.request('/api/v1/auth/token', {
      method: 'POST',
      auth: false,
      body: { accountId, deviceId, timestamp, signature },
    });
  }

  firebaseLogin({ idToken, deviceId, identityKey, signedPreKey, oneTimePreKeys, deviceProof, rotateKey }) {
    return this.request('/api/v1/auth/firebase', {
      method: 'POST',
      auth: false,
      body: {
        idToken,
        deviceId,
        identityKey,
        signedPreKey,
        oneTimePreKeys,
        deviceProof: { signature: deviceProof },
        platform: 'web',
        rotateKey: Boolean(rotateKey),
      },
    });
  }

  me() {
    return this.request('/api/v1/auth/me');
  }

  // --- keys --------------------------------------------------------------

  uploadPreKeys(prekeys) {
    return this.request('/api/v1/keys/prekeys', { method: 'POST', body: { prekeys } });
  }

  recipientDevices(accountId) {
    return this.request(`/api/v1/keys/devices/${encodeURIComponent(accountId)}`);
  }

  bundle(accountId, deviceId) {
    return this.request(
      `/api/v1/keys/bundle/${encodeURIComponent(accountId)}/${encodeURIComponent(deviceId)}`,
    );
  }

  // --- directory + profile ----------------------------------------------

  directory(limit = 100, after = null) {
    const query = new URLSearchParams({ limit: String(limit) });
    if (after) query.set('after', after);
    return this.request(`/api/v1/directory?${query.toString()}`);
  }

  entry(accountId) {
    return this.request(`/api/v1/directory/${encodeURIComponent(accountId)}`);
  }

  profile() {
    return this.request('/api/v1/profile');
  }

  updateProfile(patch) {
    return this.request('/api/v1/profile', { method: 'PATCH', body: patch });
  }
}
