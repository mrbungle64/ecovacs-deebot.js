'use strict';

const url = require('url');
const EventEmitter = require('events');
const axios = require('axios').default;
const crypto = require('crypto');
const fs = require('fs');
const constants = require('./library/constants');
const uniqid = require('uniqid');
const tools = require('./library/tools');
const { AuthError, DeviceVerificationRequired, InvalidVerificationCode, AccountSessionRejected } = require('./library/errors');

/**
 * @typedef {Object} ApiDevice
 * @property {string} [did]
 * @property {string} [name]
 * @property {string} [deviceName]
 * @property {string} [nick]
 * @property {string} [class]
 * @property {string} [company]
 * @property {string} [icon]
 * @property {string} [resource]
 * @property {number} [deviceNumber]
 */

/** @type {Object} */
const countries = require('./countries.json').countries;
/** @type {Object} */
const packageInfo = require('./package.json');

/**
 * @class EcovacsAPI
 * An instance of this class provides access to the Ecovacs account and to the API
 * @property @private {string} resource - the resource of the device
 * @property @private {string} country - the country code of the country where the Ecovacs account is registered
 * @property @private {string} continent - the continent where the Ecovacs account is registered
 * @property @private {string} deviceId - the device ID of the bot
 * @property @private {string} authDomain - the domain for the authentication API
 * @fires EcovacsAPI#credentialsUpdated
 */
class EcovacsAPI extends EventEmitter {
  /**
   * @param {string} deviceId - the device ID of the bot
   * @param {string} country - the country code of the country where the Ecovacs account is registered
   * @param {string} [continent=''] - the continent code
   * @param {string} [authDomain='ecovacs.com'] - the domain for the authentication API
   */
  constructor(deviceId, country, continent = '', authDomain = '') {
    super();
    tools.envLogInfo('Setting up EcovacsAPI instance');

    this.deviceId = deviceId;
    this.country = country.toUpperCase();
    this.continent = continent || this.getContinent();
    this.authDomain = authDomain || constants.AUTH_DOMAIN;
    this.resource = deviceId.substring(0, 8);
  }

  /**
   * Log in with the account credentials. The password is passed in plaintext:
   * it is RSA-encrypted before it is sent (`user/login2`); CN and yeedi accounts
   * still use the legacy login, which sends its MD5 hash. If the cloud rates the
   * login as high risk (new client device), it throws
   * {@link DeviceVerificationRequired}; continue with
   * {@link requestDeviceVerificationCode} and {@link verifyDevice}.
   * @param {string} accountId - Account e-mail
   * @param {string} password - Plaintext password
   * @returns {Promise<string>}
   * @throws {DeviceVerificationRequired} if the e-mail verification is required (not for CN / yeedi accounts)
   */
  async connect(accountId, password) {
    tools.envLogHeader('connect(accountId,password)');

    if (!accountId) {
      throw new Error('No account ID provided');
    }
    if (typeof password !== 'string' || !password.length) {
      throw new Error('No password provided');
    }
    if (!this.country) {
      throw new Error('No country code provided');
    }
    if (!countries[this.country]) {
      throw new Error('Wrong or unknown country code provided');
    }

    this.account = accountId;
    this.riskTicket = null;
    this.verifyId = null;

    // TODO: login2 is untested for CN and yeedi accounts, they keep the legacy
    // MD5 login (which has no e-mail verification).
    if (this.country === 'CN' || this.authDomain === constants.AUTH_DOMAIN_YD) {
      const legacyResult = await this.callUserAuthApi(this.getLoginPath(), {
        'account': accountId,
        'password': EcovacsAPI.md5(password)
      });
      return this.loginWithAccountToken(legacyResult.uid, legacyResult.accessToken);
    }

    // Fetch the key once and encrypt both values with that key.
    const publicKey = await this.getVerificationPublicKey();

    const result = await this.callVerificationApi(
      constants.USER_LOGIN2_PATH,
      {
        encryptAccount: EcovacsAPI.encryptWithPublicKey(
          accountId, publicKey
        ),
        encryptPwd: EcovacsAPI.encryptWithPublicKey(
          password, publicKey
        )
      }
    );

    // HIGH_RISK arrives inside a successful code:"0000" response.
    if (result?.loginResult === 'HIGH_RISK') {
      if (!result.riskTicket) {
        throw new Error('Login verification response is missing riskTicket');
      }

      this.riskTicket = result.riskTicket;

      throw new DeviceVerificationRequired(
        'Email verification required for this device'
      );
    }

    // A wrong password also arrives inside a successful code:"0000" response.
    if (result?.loginResult === 'PASSWORD_ERROR') {
      throw new AuthError('Incorrect account id or password', result.loginResult);
    }

    if (!result?.uid || !result?.accessToken) {
      throw new Error(`Unexpected login response: missing uid or accessToken (loginResult: ${result?.loginResult})`);
    }

    return this.loginWithAccountToken(result.uid, result.accessToken);
  }

  /**
   * Finish a login with a freshly obtained account uid + access token (from the
   * password login or from device verification), remember them as the account
   * session and announce it, so callers can persist it.
   * @param {string} uid - the account uid
   * @param {string} accessToken - the account access token
   * @returns {Promise<string>} `'ready'` on success
   * @fires EcovacsAPI#credentialsUpdated
   * @fires EcovacsAPI#accountSessionUpdated
   * @private
   */
  async loginWithAccountToken(uid, accessToken) {
    this.uid = uid;
    // Kept apart from `uid`, which completeLogin() replaces by the portal
    // userId – a different value (verified against the cloud, 2026-11-15)
    this.accountUid = uid;
    this.loginAccessToken = accessToken;
    /**
     * Fired when a new account session was obtained (password login or device
     * verification) – not on a session-based token refresh, which keeps it.
     * Persist the payload to log in later with {@link restoreAccountSession}.
     * @event EcovacsAPI#accountSessionUpdated
     * @type {import('./library/typedefs').AccountSession}
     */
    // Announced before the remaining login steps: if those fail transiently,
    // the session (and a consumed verification code) is not lost.
    this.emit('accountSessionUpdated', this.getAccountSession());
    return this.completeLogin(accessToken);
  }

  /**
   * Finish the login once a login access token has been obtained – either from
   * the password login (`connect`) or from device verification (`verifyDevice`).
   * Exchanges the token for an auth code, performs `loginByItToken`, tracks the
   * expiry and fires the `credentialsUpdated` event.
   * @param {string} loginAccessToken - the login access token
   * @returns {Promise<string>} `'ready'` on success
   * @fires EcovacsAPI#credentialsUpdated
   * @private
   */
  async completeLogin(loginAccessToken) {
    let result = await this.callUserAuthApi(constants.USER_GETAUTHCODE_PATH, {
      'uid': this.uid,
      'accessToken': loginAccessToken
    });
    this.authCode = result['authCode'];

    result = await this.callUserApiLoginByItToken();
    this.user_access_token = result['token'];
    this.uid = result['userId'];

    // `last` is the token validity in milliseconds (usually 7 days). Track the
    // refresh time well ahead of the expiry, so a failed refresh still leaves
    // time for retries or a device re-verification.
    const validityMs = Number(result['last']) > 0 ? Number(result['last']) : constants.TOKEN_DEFAULT_VALIDITY_MS;
    this.tokenExpiresAt = Date.now() + validityMs - Math.min(constants.TOKEN_REFRESH_MARGIN_MS, Math.floor(validityMs / 2));

    tools.envLogSuccess('user authentication complete');
    /**
     * Fired after a successful (re-)login with fresh credentials.
     * @event EcovacsAPI#credentialsUpdated
     * @type {import('./library/typedefs').Credentials}
     */
    this.emit('credentialsUpdated', this.getCredentials());
    return 'ready';
  }

  /**
   * Request an e-mailed device-verification code for the account used with
   * {@link connect}. This is step one of the two-step device-verification flow
   * that Ecovacs requires when {@link connect} throws a
   * {@link DeviceVerificationRequired} (the login was rated `HIGH_RISK`): the
   * cloud sends a code to the account's e-mail address. Confirm it with
   * {@link verifyDevice}.
   *
   * ```js
   * try {
   *   await api.connect(account, password);
   * } catch (e) {
   *   if (e instanceof EcovacsAPI.DeviceVerificationRequired) {
   *     await api.requestDeviceVerificationCode();
   *     // ... obtain the code from the user's mailbox ...
   *     await api.verifyDevice(code);
   *   }
   * }
   * ```
   * @returns {Promise<void>}
   */
  async requestDeviceVerificationCode() {
    if (!this.account || !this.riskTicket) {
      throw new Error('Call connect() first to obtain a login risk ticket');
    }

    this.verifyId = null;

    const result = await this.callVerificationApi(
      constants.VERIFY_SENDEMAIL_PATH,
      {
        encryptEmail: await this.encryptAccount(this.account),
        verifyType: 'EMAIL_LOGIN_RISK_CHECK',
        supportChar: 'N',
        isForce: 'N'
      }
    );

    if (!result?.verifyId) {
      throw new Error('Verification response is missing verifyId');
    }

    this.verifyId = result.verifyId;
  }

  /**
   * Confirm a device-verification code (step two) and finish the login. On
   * success the credentials are stored and the same `credentialsUpdated` event /
   * refresh mechanism as a normal login is triggered, so `authenticate()` /
   * {@link getCredentials} return the fresh credentials afterwards.
   * @param {string} code - the verification code from the e-mail (surrounding whitespace is trimmed)
   * @returns {Promise<string>} `'ready'` on success
   * @throws {InvalidVerificationCode} if the code is invalid or expired (response code `1012`)
   * @fires EcovacsAPI#credentialsUpdated
   */
  async verifyDevice(code) {
    if (!this.account || !this.riskTicket || !this.verifyId) {
      throw new Error('Request an email verification code first');
    }

    const verifyCode = String(code ?? '').trim();
    if (!verifyCode) {
      throw new Error('No verification code provided');
    }
    const result = await this.callVerificationApi(
      constants.USER_LOGIN_RISK_VERIFY_PATH,
      {
        riskTicket: this.riskTicket,
        encryptEmail: await this.encryptAccount(this.account),
        verifyId: this.verifyId,
        verifyCode
      }
    );

    if (!result?.uid || !result?.accessToken) {
      throw new Error(
        'Unexpected verification response: missing uid or accessToken'
      );
    }

    this.riskTicket = null;
    this.verifyId = null;

    return this.loginWithAccountToken(result.uid, result.accessToken);
  }

  /**
   * Get the current account session (account uid + access token, bound to this
   * client device id) for persisting, or `null` before the first login. Pass it
   * to {@link restoreAccountSession} on a later start to log in without the
   * password – a repeated password login may require device verification again.
   * The access token is as sensitive as the password: never log it.
   * @returns {import('./library/typedefs').AccountSession|null}
   */
  getAccountSession() {
    if (!this.accountUid || !this.loginAccessToken) {
      return null;
    }
    return {
      version: constants.ACCOUNT_SESSION_VERSION,
      uid: this.accountUid,
      accessToken: this.loginAccessToken,
      deviceId: this.deviceId,
      country: this.country,
      authDomain: this.authDomain
    };
  }

  /**
   * Log in from a session previously returned by {@link getAccountSession},
   * without the password. Fires `credentialsUpdated` like a normal login.
   *
   * ```js
   * try {
   *   await api.restoreAccountSession(savedSession);
   * } catch (e) {
   *   if (!(e instanceof EcovacsAPI.AccountSessionRejected)) throw e;
   *   await api.connect(account, password); // may require device verification
   * }
   * ```
   * @param {import('./library/typedefs').AccountSession} session - the stored session
   * @returns {Promise<string>} `'ready'` on success
   * @throws {AccountSessionRejected} if the session is malformed, belongs to another
   *   client device id / country / auth domain, or is no longer accepted by the cloud
   * @fires EcovacsAPI#credentialsUpdated
   */
  async restoreAccountSession(session) {
    const matches = Boolean(session)
      && (session.version === constants.ACCOUNT_SESSION_VERSION)
      && Boolean(session.uid) && Boolean(session.accessToken)
      && (session.deviceId === this.deviceId)
      && (session.country === this.country)
      && (session.authDomain === this.authDomain);
    if (!matches) {
      throw new AccountSessionRejected('Account session is invalid or belongs to a different client device id / region');
    }
    this.accountUid = session.uid;
    this.loginAccessToken = session.accessToken;
    return this.loginWithAccountSession();
  }

  /**
   * Exchange the stored account access token for fresh credentials. A rejection
   * by the auth API (any response code) discards the session and is reported as
   * {@link AccountSessionRejected}; network/portal errors pass through unchanged.
   * @returns {Promise<string>} `'ready'` on success
   * @throws {AccountSessionRejected}
   * @private
   */
  async loginWithAccountSession() {
    // A failed attempt must leave the uid of the still valid credentials alone
    const previousUid = this.uid;
    this.uid = this.accountUid;
    try {
      // user/getAuthCode returns no new access token (only authCode + ecovacsUid,
      // verified 2026-11-15), so the session is reused unchanged.
      return await this.completeLogin(this.loginAccessToken);
    } catch (e) {
      this.uid = previousUid;
      if (!(e instanceof AuthError)) {
        throw e;
      }
      this.loginAccessToken = null;
      throw new AccountSessionRejected(`Account session rejected: ${e.message}`, e.code, { cause: e });
    }
  }

  /**
   * Get the current credentials (user id + access token + expiry timestamp).
   * @returns {import('./library/typedefs').Credentials}
   */
  getCredentials() {
    return {
      userId: this.uid,
      token: this.user_access_token,
      expiresAt: this.tokenExpiresAt || null
    };
  }

  /**
   * Get the absolute timestamp (ms since epoch) at which the access token should
   * be refreshed, or `null` if not yet authenticated.
   * @returns {number|null}
   */
  getTokenExpiry() {
    return this.tokenExpiresAt || null;
  }

  /**
   * Enable automatic, proactive re-authentication before the access token
   * expires. Opt-in: when enabled, the API renews the credentials from the
   * account session (no password login) and emits a
   * {@link EcovacsAPI#event:credentialsUpdated} event with the new credentials.
   * Only if the cloud rejects the session does it fall back to a password login
   * – which may require device verification – and only if `password` was
   * given. Wire it to your bot(s) so the refreshed token is applied:
   *
   * ```js
   * api.on('credentialsUpdated', (c) => vacbot.updateUserAccessToken(c.token));
   * api.enableAutoTokenRefresh(accountId, password);
   * ```
   *
   * @param {string} [accountId] - the account ID (same as used for `connect()`)
   * @param {string} [password] - the plaintext password (same as used for `connect()`);
   *   omit both to refresh from the account session only
   * @returns {EcovacsAPI} this (for chaining)
   * @throws {Error} if neither an account session nor a password is available
   */
  enableAutoTokenRefresh(accountId, password) {
    if (!this.loginAccessToken && !password) {
      throw new Error(
        'No account session or password available for token refresh – log in first'
      );
    }

    this._autoRefresh = { accountId, password };
    this._scheduleTokenRefresh();
    return this;
  }

  /**
   * Disable automatic token refresh and cancel any pending refresh timer.
   */
  disableAutoTokenRefresh() {
    this._autoRefresh = null;
    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  /**
   * (Re)schedule the next token refresh based on the tracked expiry.
   * @private
   */
  _scheduleTokenRefresh() {
    if (!this._autoRefresh) {
      return;
    }
    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer);
    }
    const msUntilRefresh = Math.max((this.tokenExpiresAt || Date.now()) - Date.now(), 60000);
    this._refreshTimer = setTimeout(() => this._runTokenRefresh(), msUntilRefresh);
    // Don't keep the event loop alive solely for the refresh timer
    if (this._refreshTimer.unref) {
      this._refreshTimer.unref();
    }
  }

  /**
   * Perform a token refresh, then reschedule. On a transient failure, retries
   * after a short delay; if neither the session nor a password login can
   * succeed without user interaction, the auto refresh is disabled.
   * @private
   * @fires EcovacsAPI#credentialsRefreshError
   */
  async _runTokenRefresh() {
    if (!this._autoRefresh) {
      return;
    }
    try {
      // updates the token/expiry and emits 'credentialsUpdated'
      await this._refreshCredentials();
      this._scheduleTokenRefresh();
    } catch (e) {
      tools.envLogError(`token refresh failed: ${e.message}`);
      /**
       * Fired when an automatic token refresh attempt fails.
       * @event EcovacsAPI#credentialsRefreshError
       * @type {Error}
       */
      this.emit('credentialsRefreshError', e);
      if (!this._autoRefresh) {
        return;
      }
      if ((e instanceof DeviceVerificationRequired) || (e instanceof AccountSessionRejected)) {
        this.disableAutoTokenRefresh();
        return;
      }
      if (this._refreshTimer) {
        clearTimeout(this._refreshTimer);
      }
      this._refreshTimer = setTimeout(() => this._runTokenRefresh(), 5 * 60 * 1000);
      if (this._refreshTimer.unref) {
        this._refreshTimer.unref();
      }
    }
  }

  /**
   * Renew the credentials from the account session; fall back to a password
   * login only if the session was rejected and a plaintext password is available.
   * @returns {Promise<string>} `'ready'` on success
   * @private
   */
  async _refreshCredentials() {
    const { accountId, password } = this._autoRefresh;

    if (this.loginAccessToken) {
      try {
        return await this.loginWithAccountSession();
      } catch (e) {
        if (!(e instanceof AccountSessionRejected) || !password) {
          throw e;
        }

        tools.envLogNotice(
          'account session rejected – falling back to password login'
        );
      }
    }

    if (!password) {
      throw new AccountSessionRejected(
        'No account session available for token refresh'
      );
    }

    return this.connect(accountId, password);
  }

  /**
   * Select between an Ecovacs and a yeedi value based on the configured auth domain.
   * @template T
   * @param {T} ecovacsValue - value to use for the Ecovacs auth domain
   * @param {T} yeediValue - value to use for the yeedi auth domain
   * @returns {T}
   * @private
   */
  _authDomainValue(ecovacsValue, yeediValue) {
    return this.authDomain === constants.AUTH_DOMAIN_YD ? yeediValue : ecovacsValue;
  }

  /**
   * Get the parameters for the user login
   * @param {Object} params - an object with the data to retrieve the parameters
   * @returns {string} the parameters
   */
  getUserLoginParams(params) {
    params['authTimeZone'] = 'GMT-8';

    // Sign over the meta object merged with the request params (params win on conflict).
    const authSignParams = { ...this.getMetaObject(), ...params };

    const authAppkey = this._authDomainValue(constants.AUTH_USERLOGIN_AUTH_APPKEY, constants.AUTH_USERLOGIN_AUTH_APPKEY_YD);
    const authSecret = this._authDomainValue(constants.AUTH_USERLOGIN_SECRET, constants.AUTH_USERLOGIN_SECRET_YD);

    return this.buildQueryList(params, authSignParams, authAppkey, authSecret);
  }

  /**
   * Get the parameters for authentication
   * @param {Object} params - an object with the data to retrieve the parameters
   * @returns {string} the parameters
   */
  getAuthParams(params) {
    params['openId'] = 'global';

    const authAppkey = this._authDomainValue(constants.AUTH_GETAUTH_AUTH_APPKEY, constants.AUTH_GETAUTH_AUTH_APPKEY_YD);
    const authSecret = this._authDomainValue(constants.AUTH_GETAUTH_SECRET, constants.AUTH_GETAUTH_SECRET_YD);

    return this.buildQueryList(params, params, authAppkey, authSecret);
  }

  /**
   * Used to generate the URL search parameters for the request
   * @param params - the basic set of parameters for the request
   * @param authSignParams - additional set of parameters for the request
   * @param authAppkey - The appkey for the request
   * @param authSecret - The secret key for the request
   * @returns An array of query strings
   */
  buildQueryList(params, authSignParams, authAppkey, authSecret) {
    const authSignText = this.buildAuthSignText(authAppkey, authSignParams, authSecret);

    params['authAppkey'] = authAppkey;
    params['authSign'] = EcovacsAPI.md5(authSignText);

    return tools.paramsToQueryList(params);
  }

  buildAuthSignText(authAppkey, authSignParams, authSecret) {
    let authSignText = authAppkey;
    const keys = Object.keys(authSignParams);
    keys.sort();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      authSignText += k + "=" + authSignParams[k];
    }
    authSignText += authSecret;
    return authSignText;
  }

  /**
   * Get the meta-object that will be used to make a request to the server
   * @returns {import('./library/typedefs').MetaObject}
   */
  getMetaObject() {
    const appCode = this._authDomainValue('global_e', 'yd_global_e');
    const appVersion = this._authDomainValue('2.2.3', '1.3.0');
    // deviceType 1 = Android
    return {
      'country': this.country,
      'lang': 'EN',
      'deviceId': this.deviceId,
      'appCode': appCode,
      'appVersion': appVersion,
      'channel': 'google_play',
      'deviceType': '1'
    };
  }

  /**
   * Get the meta-object for the device-verification endpoints. Derives from
   * {@link getMetaObject} (inheriting the correct appCode via
   * {@link _authDomainValue}) and overrides only the country casing and the
   * distinct app version the verification endpoints require.
   * @returns {import('./library/typedefs').MetaObject}
   */
  getVerificationMetaObject() {
    return {
      ...this.getMetaObject(),
      'country': this.country.toLowerCase(),
      'appVersion': constants.VERIFY_APP_VERSION
    };
  }

  /**
   * Build the per-request metadata (request id, timestamp, time zone) shared by
   * the signed device-verification requests.
   * @returns {{requestId: string, authTimespan: number, authTimeZone: string}}
   */
  getRequestMetadata() {
    const now = Date.now() / 1000;              // seconds as a float
    return {
      'requestId': EcovacsAPI.md5(String(now)), // md5 of the seconds-float, not ms
      'authTimespan': Math.floor(now * 1000),   // milliseconds as an integer
      'authTimeZone': 'GMT-8'
    };
  }

  /**
   * Call one of the signed device-verification GET endpoints. Uses the same
   * private-API host and signing scheme as `user/login` but with the
   * verification meta object (see {@link getVerificationMetaObject}).
   * @param {string} endpoint - the endpoint, e.g. `common/getConfig`
   * @param {Object} params - the endpoint-specific parameters (before signing)
   * @returns {Promise<Object|Array>} the response `data`
   * @private
   */
  async callVerificationApi(endpoint, params) {
    tools.envLogHeader(`callVerificationApi('${endpoint}')`);
    const meta = this.getVerificationMetaObject();
    const requestParams = { ...params, ...this.getRequestMetadata() };

    // Sign over the meta object merged with the request params (params win).
    const authSignParams = { ...meta, ...requestParams };
    const authAppkey = this._authDomainValue(constants.AUTH_USERLOGIN_AUTH_APPKEY, constants.AUTH_USERLOGIN_AUTH_APPKEY_YD);
    const authSecret = this._authDomainValue(constants.AUTH_USERLOGIN_SECRET, constants.AUTH_USERLOGIN_SECRET_YD);
    const query = this.buildQueryList(
      requestParams,
      authSignParams,
      authAppkey,
      authSecret
    );

    const portalPath = this.getPortalPath(endpoint);
    const portalUrl = new url.URL(tools.formatString(portalPath + '/' + endpoint, meta));
    const searchParams = new url.URLSearchParams(query);

    tools.envLogInfo(`portalUrl.href: '${portalUrl.href}'`);
    // The Ecovacs cloud sporadically returns HTTP 502; retry defensively.
    const res = await tools.withRetry(
      () => axios.get(portalUrl.href, { params: searchParams }),
      { retryOn: ({ error }) => tools.isBadGatewayError(error) }
    );
    return this.handleAuthResponse(res.data);
  }

  /**
   * Fetch (and cache) the RSA public key used to encrypt the account for the
   * device-verification requests. Retrieves it via `common/getConfig`, whose
   * response is a list; the `PUBLIC.KEY.CONFIG` entry's `value` is a JSON string
   * `{"publicKey":"<base64 SPKI DER>"}`.
   * @returns {Promise<string>} the base64-encoded SPKI DER public key
   * @private
   */
  async getVerificationPublicKey() {
    if (this.verificationPublicKey) {
      return this.verificationPublicKey;
    }
    const config = await this.callVerificationApi(constants.VERIFY_GETCONFIG_PATH, {
      'keys': constants.VERIFY_PUBLIC_KEY_CONFIG_KEY
    });
    if (!Array.isArray(config)) {
      throw new Error('Unexpected getConfig response (expected a list)');
    }
    const entry = config.find((e) => e && e.key === constants.VERIFY_PUBLIC_KEY_CONFIG_KEY);
    if (!entry) {
      throw new Error(`getConfig response is missing the ${constants.VERIFY_PUBLIC_KEY_CONFIG_KEY} entry`);
    }
    let publicKey;
    try {
      const parsed = JSON.parse(entry.value);
      publicKey = parsed && parsed.publicKey;
    } catch (e) {
      throw new Error(`Failed to parse ${constants.VERIFY_PUBLIC_KEY_CONFIG_KEY} JSON value`, { cause: e });
    }
    if (!publicKey) {
      throw new Error(`getConfig entry ${constants.VERIFY_PUBLIC_KEY_CONFIG_KEY} is missing the publicKey property`);
    }
    this.verificationPublicKey = publicKey;
    return publicKey;
  }

  /**
   * Encrypt the account (e-mail) with the device-verification public key using
   * RSA / PKCS#1 v1.5 padding, base64-encoded.
   * @param {string} account - the account (e-mail) to encrypt
   * @returns {Promise<string>} the base64-encoded ciphertext
   * @private
   */
  async encryptAccount(account) {
    const publicKey = await this.getVerificationPublicKey();
    return EcovacsAPI.encryptWithPublicKey(account, publicKey);
  }

  /**
   * @param {string} loginPath - the login path
   * @param {Object} params - an object with the data to retrieve the parameters
   * @returns {Promise<Object>} an object including access token and user ID
   */
  async callUserAuthApi(loginPath, params) {
    if (loginPath === 'user/login') {
      tools.envLogHeader(`callUserAuthApi('${loginPath}',{account:accountId,password:password})`);
    } else {
      // The account access token is a long-lived, persistable secret: mask it
      const loggedParams = params.accessToken ? { ...params, accessToken: '***' } : params;
      tools.envLogHeader(`callUserAuthApi('${loginPath}',${JSON.stringify(loggedParams)})`);
    }
    const portalPath = this.getPortalPath(loginPath);
    let portalUrl;
    let searchParams;
    params['authTimespan'] = Date.now();
    if (loginPath === constants.USER_GETAUTHCODE_PATH) {
      params['bizType'] = '';
      params['deviceId'] = this.deviceId;
      portalUrl = new url.URL(tools.formatString(portalPath, this.getMetaObject()));
      searchParams = new url.URLSearchParams(this.getAuthParams(params));
    } else {
      params['requestId'] = EcovacsAPI.md5(uniqid());
      portalUrl = new url.URL(tools.formatString(portalPath + "/" + loginPath, this.getMetaObject()));
      searchParams = new url.URLSearchParams(this.getUserLoginParams(params));
    }

    const axiosConfig = {
      params: searchParams
    };

    tools.envLogInfo(`portalUrl.href: '${portalUrl.href}'`);
    tools.envLogInfo(`searchParams: '${searchParams.toString()}'`);
    // The Ecovacs cloud sporadically returns HTTP 502; retry defensively.
    const res = await tools.withRetry(
      () => axios.get(portalUrl.href, axiosConfig),
      { retryOn: ({ error }) => tools.isBadGatewayError(error) }
    );
    const result = res.data;
    return this.handleAuthResponse(result);
  }

  /**
   * Shared handler for the private auth API response envelope (`user/login`,
   * `user/getAuthCode` and the device-verification endpoints). Returns the
   * `data` payload on success (a list for `common/getConfig`, an object
   * otherwise) or throws a typed error for a known failure code.
   *
   * Security: a successful response may carry tokens / credentials, so only the
   * response code is logged here – never the full payload.
   * @param {Object} result - the parsed response envelope (`{ code, data, msg }`)
   * @returns {Object|Array} the response `data`
   * @throws {DeviceVerificationRequired} on code `1013`
   * @throws {InvalidVerificationCode} on code `1012`
   * @private
   */
  handleAuthResponse(result) {
    tools.envLogInfo(`auth response code: ${result.code}`);
    if (result.code === '0000') {
      return result.data;
    }
    if (result.msg) {
      tools.envLogInfo(`auth response message: ${result.msg}`);
    }
    // '1005' and '1010' both indicate an invalid account id / password
    // (the latter matches deebot-client's invalid-authentication handling).
    if ((result.code === '1005') || (result.code === '1010')) {
      throw new AuthError('Incorrect account id or password', result.code);
    }
    // '1012' -> supplied verification code invalid/expired.
    if (result.code === '1012') {
      throw new InvalidVerificationCode(result.msg);
    }
    // '1013' -> the client device id must be verified before login can proceed.
    if (result.code === '1013') {
      throw new DeviceVerificationRequired(result.msg);
    }
    throw new AuthError(`Failure code ${result.code}: ${result.msg}`, result.code);
  }

  /**
   * Returns the portal path for the given login path
   * @param {string} loginPath - the path for the login
   * @returns {string} the portal path
   */
  getPortalPath(loginPath) {
    let portalPath = constants.AUTH_GL_API;
    if (loginPath === constants.USER_GETAUTHCODE_PATH) {
      portalPath = constants.AUTH_GL_OPENAPI;
    } else if (loginPath === constants.USER_LOGIN2_PATH || loginPath === constants.USER_LOGIN_RISK_VERIFY_PATH) {
      portalPath = constants.AUTH_GL_LOGIN;
    }
    portalPath = tools.formatString(portalPath, { domain: this.authDomain });
    if (this.country === 'CN') {
      portalPath = portalPath.replace('.com', '.cn');
    }
    return portalPath;
  }

  /**
   * @param {string} loginPath - the API path
   * @param {string} func - the API function to be called
   * @param {Object} args - an object with the params for the POST request
   * @returns {Promise<Object>}
   */
  async callPortalApi(loginPath, func, args) {
    tools.envLogHeader(`callPortalApi('${loginPath}','${func}','${JSON.stringify(args)}')`);
    const params = { 'todo': func, ...args };
    tools.envLogInfo(`params: ${JSON.stringify(params)}`);

    const portalUrlFormat = tools.getPortalUrlFormat(this.country, this.continent);
    const portalUrl = tools.formatString(portalUrlFormat + "/" + loginPath, { continent: this.continent });
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(JSON.stringify(params))
    };
    tools.envLogInfo(`portalUrl: '${portalUrl}'`);
    // Retry on HTTP 502 (Bad Gateway) and on the transient 'set token error'
    // that `loginByItToken` occasionally returns. Other responses pass through
    // unchanged to the success/error handling below.
    const res = await tools.withRetry(
      () => axios.post(portalUrl, params, { headers: headers }),
      {
        retryOn: ({ error, result }) => {
          if (error) {
            return tools.isBadGatewayError(error);
          }
          const data = result && result.data;
          return Boolean(data && data['result'] === 'fail' && data['error'] === 'set token error.');
        }
      }
    );

    const response = res.data;
    if ((response['result'] !== 'ok') && (response['ret'] !== 'ok') && (response['msg'] !== 'success')) {
      tools.envLogError(`failure code '${response['errno']}' (${response['error']}) for call '${func}'`);
      const message = `Failure code ${response['errno']} (${response['error']}) for call ${func}`;
      // '0004' ("user login expired") on loginByItToken: the account session is
      // no longer valid, or was obtained with another client device id.
      if (func === 'loginByItToken' && String(response['errno']) === '0004') {
        throw new AuthError(message, '0004');
      }
      throw new Error(message);
    } else {
      tools.envLogPayload(response);
    }
    return response;
  }

  /**
   * It calls the API to login by access token
   * @returns {Promise<import('./library/typedefs').ItTokenResult>} an object including user token and user ID
   */
  callUserApiLoginByItToken() {
    let org = this._authDomainValue('ECOWW', 'ECOYDWW');
    let country = this.country;
    if (this.country === 'CN') {
      org = this._authDomainValue('ECOCN', 'ECOYDCN');
      country = 'Chinese';
    }
    return this.callPortalApi(constants.USER_API_PATH, 'loginByItToken', {
      'edition': 'ECOGLOBLE',
      'userId': this.uid,
      'token': this.authCode,
      'realm': constants.REALM,
      'resource': this.resource,
      'org': org,
      'last': '',
      'country': country
    });
  }

  /**
   * Get the login path for the current country
   * @returns {string} the login path is being returned.
   */
  getLoginPath() {
    let loginPath = constants.USER_LOGIN_PATH;
    if (this.country === 'CN') {
      loginPath = `${loginPath}CheckMobile`;
    }
    return loginPath;
  }

  /**
   * @returns {Promise<Object>} a dictionary of Ecovacs products
   */
  async getConfigProducts() {
    const data = await this.callPortalApi('pim/product/getConfigProducts', 'GetConfigProducts', {
      'userid': this.uid,
      'auth': {
        'with': 'users',
        'userid': this.uid,
        'realm': constants.REALM,
        'token': this.user_access_token,
        'resource': this.resource
      }
    });
    return data['data'];
  }

  /**
   * @param {string} api - the API path
   * @param {string} func - the API function to be called
   * @returns {Promise<Object>} a dictionary of all devices of the users Ecovacs account
   */
  async getDevices(api = constants.USER_API_PATH, func = 'GetDeviceList') {
    const data = await this.callPortalApi(api, func, {
      'userid': this.uid,
      'auth': {
        'with': 'users',
        'userid': this.uid,
        'realm': constants.REALM,
        'token': this.user_access_token,
        'resource': this.resource
      }
    });
    return data['devices'];
  }

  /**
   * @returns {Promise<Array<ApiDevice>>} a list of all devices of the users Ecovacs account
   */
  async devices() {
    const deviceList = await this.getDevices(constants.USER_API_PATH, 'GetDeviceList');
    const globalDeviceList = await this.getDevices('appsvr/app.do', 'GetGlobalDeviceList');
    return this.mergeDeviceLists(deviceList, globalDeviceList);
  }

  /**
   * Merge the data from the global device list (GetGlobalDeviceList)
   * with the data from the device list (GetDeviceList) of the users Ecovacs account
   * @param {Object} deviceList - the list of devices of the Ecovacs account
   * @param {Object} globalDeviceList - the global device list returned by the API
   * @returns {Object} a dictionary of all known devices
   */
  mergeDeviceLists(deviceList, globalDeviceList) {
    // The two lists are not returned in the same order, so index the global
    // list by `did` and merge each device with its global counterpart. Returns
    // fresh objects (no mutation of either input list).
    const globalDevicesByDid = new Map(globalDeviceList.map((device) => [device.did, device]));
    return deviceList.map((device, deviceNumber) => {
      const globalDevice = globalDevicesByDid.get(device.did);
      return globalDevice ? { ...device, ...globalDevice, deviceNumber } : device;
    });
  }

  /**
   * Get all known devices
   * @returns {Object} a dictionary of all known devices
   */
  getAllKnownDevices() {
    return tools.getAllKnownDevices();
  }

  /**
   * Get the name of the country from the countries object
   * @returns {string} the name of the country
   */
  getCountryName() {
    if (countries[this.country]) {
      return countries[this.country].name;
    }
    return 'unknown';
  }

  /**
   * Get the continent code from the countries object
   * @returns {string} the continent (lower case)
   */
  getContinent() {
    if (countries[this.country]) {
      return countries[this.country].continent.toLowerCase();
    }
    return 'ww';
  }

  /**
   * Get an `EcovacsDevice` instance for a device, using the credentials of the
   * current API session (convenience wrapper for `getDevice`, with only 1 parameter).
   * @param {ApiDevice} vacuum - The object for the device, retrieved by the `devices` dictionary
   * @param {Object} [options] - optional transport overrides forwarded to the device session (see {@link getDevice}); mainly for local testing
   * @returns {import('./library/ecovacsDevice')} a corresponding instance of the `EcovacsDevice` class
   */
  getDeviceObj(vacuum, options = {}) {
    return this.getDevice(this.uid, EcovacsAPI.REALM, this.resource, this.user_access_token, vacuum, '', options);
  }

  /**
   * @deprecated Use `getDeviceObj()` instead. Retained as a backward-compatible alias.
   * @param {ApiDevice} vacuum - The object for the device, retrieved by the `devices` dictionary
   * @param {Object} [options] - optional transport overrides forwarded to the device session
   * @returns {import('./library/ecovacsDevice')} a corresponding instance of the `EcovacsDevice` class
   */
  getVacBotObj(vacuum, options = {}) {
    return this.getDeviceObj(vacuum, options);
  }

  /**
   * Get a corresponding instance of the `EcovacsDevice` class
   * @param {string} user - the user ID (retrieved from Ecovacs API)
   * @param {string} hostname - the host name (for the Ecovacs API)
   * @param {string} resource - the resource of the device
   * @param {string} userToken - the user token
   * @param {ApiDevice} vacuum - the object for the specific device retrieved by the devices dictionary
   * @param {string} [continent] - the continent
   * @param {Object} [options] - optional transport overrides forwarded to the device session (see {@link EcovacsDeviceSession}); `{serverAddress, serverPort, protocol, rejectUnauthorized}`. The first three are mainly for local testing; `rejectUnauthorized` defaults to `false` because the Ecovacs cloud broker uses a private CA that is not publicly verifiable — set it to `true` only for a local broker whose CA Node can verify
   * @returns {import('./library/ecovacsDevice')} a corresponding instance of the `EcovacsDevice` class
   */
  getDevice(user, hostname, resource, userToken, vacuum, continent = '', options = {}) {
    tools.envLogHeader(`getDevice('${user}','${hostname}','${resource}','${userToken}','${vacuum}','${continent}')`);
    if (continent !== '') {
      tools.envLogWarn(`got value '${continent}' for continent (deprecated)`);
    }
    let DeviceClass;
    const is950Type = EcovacsAPI.isDeviceClass950type(vacuum['class']);
    const is950Type_v2 = EcovacsAPI.isDeviceClass950v2type(vacuum['class']);
    if (is950Type) {
      if (is950Type_v2) {
        tools.envLogSuccess(`'MQTT/JSON V2' model identified`);
      }
      else {
        tools.envLogSuccess(`'MQTT/JSON' model identified`);
      }
      DeviceClass = require('./library/ecovacsDevice');
    } else {
      const msg = `'XML' based model identified (unsupported)`;
      tools.envLogError(msg);
      throw new Error(msg);
    }
    return new DeviceClass(user, hostname, resource, userToken, vacuum, this.getContinent(), this.country, '', this.authDomain, options);
  }

  /**
   * @deprecated Use `getDevice()` instead. Retained as a backward-compatible alias.
   * @param {string} user - the user ID (retrieved from Ecovacs API)
   * @param {string} hostname - the host name (for the Ecovacs API)
   * @param {string} resource - the resource of the device
   * @param {string} userToken - the user token
   * @param {ApiDevice} vacuum - the object for the specific device retrieved by the devices dictionary
   * @param {string} [continent] - the continent
   * @param {Object} [options] - optional transport overrides forwarded to the device session
   * @returns {import('./library/ecovacsDevice')} a corresponding instance of the `EcovacsDevice` class
   */
  getVacBot(user, hostname, resource, userToken, vacuum, continent = '', options = {}) {
    return this.getDevice(user, hostname, resource, userToken, vacuum, continent, options);
  }

  /**
   * Get the version of the package
   * @returns {string} the version of the package
   */
  getVersion() {
    return packageInfo.version;
  }

  /**
   * Get the version of the package
   * @returns {string} the version of the package
   */
  static version() {
    return packageInfo.version;
  }

  /**
   * Is map rendering available? Always true – rendering is pure JS now.
   * Kept for backward compatibility (formerly reported native `canvas` availability).
   * @returns {boolean} always true
   */
  getCanvasModuleIsAvailable() {
    return EcovacsAPI.isCanvasModuleAvailable();
  }

  /**
   * Is map rendering available? Always true – rendering is pure JS now.
   * Kept for backward compatibility (formerly reported native `canvas` availability).
   * @returns {boolean} always true
   */
  static isCanvasModuleAvailable() {
    return tools.isCanvasModuleAvailable();
  }

  /**
   * @param {string} company
   * @returns {boolean}
   */
  static isMQTTProtocolUsed(company) {
    return (company === 'eco-ng');
  }

  /**
   * Returns true if the device class is not a legacy model (i.e. is 950 type or newer)
   * @param {string} deviceClass - The device class to check
   * @returns {boolean} true if not legacy
   */
  static isDeviceClass950type(deviceClass) {
    return tools.getDeviceProperty(deviceClass, 'type', 'legacy') !== 'legacy';
  }

  /**
   * Returns true if the device class is 950_v2 type
   * (i.e. implements the newer `_V2` JSON/MQTT commands).
   * Reads the canonical `V2` property, so it agrees with
   * `EcovacsDevice.is950type_V2()`.
   * @param {string} deviceClass - The device class to check
   * @returns {boolean} the value of the canonical `V2` property
   */
  static isDeviceClass950v2type(deviceClass) {
    return tools.getDeviceProperty(deviceClass, 'V2', false);
  }

  /**
   * Returns true if the device class is not 950 type
   * @param {string} deviceClass - The device class of the device
   * @returns {boolean} a boolean value.
   */
  static isDeviceClassNot950type(deviceClass) {
    return (!EcovacsAPI.isDeviceClass950type(deviceClass));
  }

  /**
   * Given a machine id and a device number, return the device ID
   * @param {string} machineId - the id of the device
   * @param {number} [deviceNumber=0] - the device number is a number that is assigned to each device
   * @returns {string} the device ID
   */
  static getDeviceId(machineId, deviceNumber = 0) {
    return EcovacsAPI.md5(machineId + deviceNumber.toString());
  }

  /**
   * Create a hash of the given text using the MD5 algorithm.
   * NOTE: MD5 is mandated by the Ecovacs API request-signature scheme (authSign)
   * and request-id generation — it is NOT used as a security primitive here.
   * @param {string} text - the text to be hashed
   * @returns {string} the MD5 hash of the text
   */
  static md5(text) {
    return crypto.createHash('md5').update(text || '').digest("hex");
  }

  /**
   * It takes a string and encrypts it using the public key
   * @param {string} text - the text to encrypt
   * @returns {string} the encrypted string
   */
  static encrypt(text) {
    return crypto.publicEncrypt({
      key: EcovacsAPI.PUBLIC_KEY,
      padding: crypto.constants.RSA_PKCS1_PADDING
    }, Buffer.from(text)).toString('base64');
  }

  /**
   * Encrypt text with a base64-encoded SPKI DER RSA public key using
   * PKCS#1 v1.5 padding. Used for the device-verification account encryption
   * where the key is fetched at runtime (see {@link getVerificationPublicKey}).
   * @param {string} text - the text to encrypt
   * @param {string} base64Der - the base64-encoded SPKI DER public key
   * @returns {string} the base64-encoded ciphertext
   */
  static encryptWithPublicKey(text, base64Der) {
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(base64Der, 'base64'),
      format: 'der',
      type: 'spki'
    });
    return crypto.publicEncrypt({
      key: publicKey,
      padding: crypto.constants.RSA_PKCS1_PADDING
    }, Buffer.from(text, 'utf8')).toString('base64');
  }

  logInfo(message) {
    tools.logInfo(message);
  }

  logWarn(message) {
    tools.logWarn(message);
  }

  logError(message) {
    tools.logError(message);
  }

  logEvent(event, value) {
    tools.logEvent(event, value);
  }
}

EcovacsAPI.PUBLIC_KEY = fs.readFileSync(__dirname + "/key.pem", "utf8");
EcovacsAPI.REALM = constants.REALM;

const errors = require('./library/errors');
// Expose the auth error types as static properties so callers can do
// `err instanceof EcovacsAPI.DeviceVerificationRequired`.
EcovacsAPI.AuthError = errors.AuthError;
EcovacsAPI.DeviceVerificationRequired = errors.DeviceVerificationRequired;
EcovacsAPI.InvalidVerificationCode = errors.InvalidVerificationCode;
EcovacsAPI.AccountSessionRejected = errors.AccountSessionRejected;

module.exports.EcovacsAPI = EcovacsAPI;
/** @deprecated Use EcovacsAPI instead */
module.exports.EcoVacsAPI = EcovacsAPI;
module.exports.countries = countries;
module.exports.AuthError = errors.AuthError;
module.exports.DeviceVerificationRequired = errors.DeviceVerificationRequired;
module.exports.InvalidVerificationCode = errors.InvalidVerificationCode;
module.exports.AccountSessionRejected = errors.AccountSessionRejected;
module.exports.EcovacsDevice = require('./library/ecovacsDevice');
/** @deprecated Use EcovacsDevice instead */
module.exports.VacBot = module.exports.EcovacsDevice;
