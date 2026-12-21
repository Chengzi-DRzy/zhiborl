import { createRemoteJWKSet, jwtVerify } from 'jose';

export function createOidc({ baseUrl, clientService, clientSecret, fetchImpl = fetch }) {
  const keys = createRemoteJWKSet(new URL(baseUrl + '/.well-known/jwks.json'));
  const basicAuth = 'Basic ' + Buffer.from(clientService + ':' + clientSecret).toString('base64');

  async function token(params, { requireRefresh = true } = {}) {
    const response = await fetchImpl(baseUrl + '/oauth/token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: basicAuth },
      body: new URLSearchParams(params),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error('网关未能续期或交换授权'), {
      authRequired: data.error === 'invalid_grant', code: data.error === 'invalid_grant' ? 'AUTH_TOKEN_INVALID' : 'TOKEN_EXCHANGE_FAILED',
    });
    if (data.token_type?.toLowerCase() !== 'bearer' || !data.access_token || (requireRefresh && !data.refresh_token)) {
      throw new Error('网关未返回完整授权');
    }
    return data;
  }

  async function verifyIdToken(idToken, nonce) {
    if (!idToken) throw new Error('网关未返回身份凭证');
    const { payload } = await jwtVerify(idToken, keys, {
      algorithms: ['ES256', 'RS256'], issuer: (baseUrl), audience: clientService, requiredClaims: ['exp', 'sub', 'nonce'],
    });
    if (payload.nonce !== nonce) throw new Error('网关授权验证未通过');
    return payload;
  }

  return {
    authorizeUrl({ redirectUri, state, nonce, challenge, scope = 'openid profile' }) {
      return `${baseUrl}/oauth/authorize?${new URLSearchParams({
        client_id: clientService,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope,
        state,
        nonce,
        code_challenge_method: 'S256',
        code_challenge: challenge,
      })}`;
    },
    async exchange({ code, verifier, nonce, redirectUri }) {
      const t = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
      await verifyIdToken(t.id_token, nonce);
      if (!t.scope?.split(' ').includes('offline_access')) throw new Error('网关授权验证未通过');
      return t;
    },
    async exchangeWebLogin({ code, verifier, nonce, redirectUri }) {
      const t = await token(
        { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri },
        { requireRefresh: false },
      );
      const claims = await verifyIdToken(t.id_token, nonce);
      return { ...t, claims };
    },
    async revoke(refreshToken) {
      if (!refreshToken) return;
      await fetchImpl(baseUrl + '/oauth/revoke', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { authorization: basicAuth },
        body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token' }),
      }).catch(() => {});
    },
    refresh: refreshToken => token({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  };
}
