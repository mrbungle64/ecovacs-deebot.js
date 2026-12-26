'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const axios = require('axios').default;
const ecovacsDeebot = require('../index.js');
const { getConfigResponse, decryptWithTestKey } = require('./helpers/auth');
const { EcovacsAPI, DeviceVerificationRequired, InvalidVerificationCode } = ecovacsDeebot;

/** An API instance that already got a `HIGH_RISK` login result (see `connect()`). */
function createApiWithRiskTicket() {
  const api = new EcovacsAPI('deviceId123', 'de');
  api.account = 'user@example.com';
  api.riskTicket = 'risk_ticket';
  return api;
}

/** An API instance that also requested the e-mailed code (see `requestDeviceVerificationCode()`). */
function createApiWithVerifyId() {
  const api = createApiWithRiskTicket();
  api.verifyId = 'verify_id';
  return api;
}

describe('Device verification', function () {
  let originalGet;
  let originalPost;

  beforeEach(() => {
    originalGet = axios.get;
    originalPost = axios.post;
  });

  afterEach(() => {
    axios.get = originalGet;
    axios.post = originalPost;
  });

  it('connect() reports the legacy response code 1013 as AuthError, as there is no verification flow for it', async function () {
    const api = new EcovacsAPI('deviceId123', 'cn');
    axios.get = async () => ({ data: { code: '1013', msg: 'verify device' } });
    await assert.rejects(
      api.connect('user@example.com', 'password'),
      (err) => {
        assert.ok(err instanceof EcovacsAPI.AuthError, 'expected AuthError');
        assert.ok(!(err instanceof DeviceVerificationRequired), 'must not start the verification flow');
        assert.strictEqual(err.code, '1013');
        return true;
      }
    );
  });

  it('requestDeviceVerificationCode() calls getConfig + sendEmailVerifyCode, RSA-encrypts the email and keeps the verifyId', async function () {
    const api = createApiWithRiskTicket();

    let getConfigCalled = false;
    let sendEmailCalled = false;
    let capturedEncryptEmail = null;
    let capturedSendParams = null;

    axios.get = async (reqUrl, config) => {
      if (reqUrl.includes('common/getConfig')) {
        getConfigCalled = true;
        return { data: getConfigResponse };
      }
      if (reqUrl.includes('user/sendEmailVerifyCode')) {
        sendEmailCalled = true;
        capturedSendParams = config.params;
        capturedEncryptEmail = config.params.get('encryptEmail');
        return { data: { code: '0000', data: { verifyId: 'verify_id' } } };
      }
      throw new Error(`unexpected GET ${reqUrl}`);
    };

    await api.requestDeviceVerificationCode();

    assert.ok(getConfigCalled, 'getConfig should be called');
    assert.ok(sendEmailCalled, 'sendEmailVerifyCode should be called');
    assert.strictEqual(capturedSendParams.get('verifyType'), 'EMAIL_LOGIN_RISK_CHECK');
    assert.strictEqual(capturedSendParams.get('supportChar'), 'N');
    assert.strictEqual(capturedSendParams.get('isForce'), 'N');
    // Request is signed
    assert.ok(capturedSendParams.get('authSign'), 'request should be signed');
    assert.ok(capturedSendParams.get('authAppkey'), 'request should carry the app key');
    // The encrypted email decrypts back to the account with the test private key
    assert.ok(capturedEncryptEmail, 'encryptEmail should be present');
    assert.strictEqual(decryptWithTestKey(capturedEncryptEmail), 'user@example.com');
    assert.strictEqual(api.verifyId, 'verify_id');
  });

  it('requestDeviceVerificationCode() throws if the response carries no verifyId', async function () {
    const api = createApiWithRiskTicket();
    axios.get = async (reqUrl) => {
      if (reqUrl.includes('common/getConfig')) return { data: getConfigResponse };
      return { data: { code: '0000', data: {} } };
    };
    await assert.rejects(api.requestDeviceVerificationCode(), /missing verifyId/);
    assert.strictEqual(api.verifyId, null);
  });

  it('getConfig public key is cached (only fetched once across calls)', async function () {
    const api = createApiWithRiskTicket();

    let getConfigCount = 0;
    axios.get = async (reqUrl) => {
      if (reqUrl.includes('common/getConfig')) {
        getConfigCount++;
        return { data: getConfigResponse };
      }
      return { data: { code: '0000', data: { verifyId: 'verify_id' } } };
    };

    await api.requestDeviceVerificationCode();
    await api.requestDeviceVerificationCode();
    assert.strictEqual(getConfigCount, 1, 'getConfig should only run once (cached)');
  });

  it('verifyDevice() trims the code, sends the risk ticket, completes the login and caches the credentials', async function () {
    const api = createApiWithVerifyId();

    let verifyParams = null;

    axios.get = async (reqUrl, config) => {
      if (reqUrl.includes('common/getConfig')) {
        return { data: getConfigResponse };
      }
      if (reqUrl.includes('user/loginByRiskVerify')) {
        verifyParams = config.params;
        assert.ok(reqUrl.includes('/v2/private/'), 'loginByRiskVerify runs over the v2 private API');
        return { data: { code: '0000', data: { uid: 'verified_uid', accessToken: 'verified_access_token' } } };
      }
      if (reqUrl.includes('getAuthCode')) {
        return { data: { code: '0000', data: { authCode: 'mock_auth_code' } } };
      }
      throw new Error(`unexpected GET ${reqUrl}`);
    };

    axios.post = async () => ({
      data: { result: 'ok', token: 'final_user_token', userId: 'final_user_id', last: '604800000' }
    });

    const status = await api.verifyDevice(' 123456 ');

    assert.strictEqual(status, 'ready');
    assert.strictEqual(verifyParams.get('verifyCode'), '123456', 'code should be trimmed');
    assert.strictEqual(verifyParams.get('riskTicket'), 'risk_ticket');
    assert.strictEqual(verifyParams.get('verifyId'), 'verify_id');
    assert.strictEqual(decryptWithTestKey(verifyParams.get('encryptEmail')), 'user@example.com');
    // Credentials cached & completeLogin ran loginByItToken
    const creds = api.getCredentials();
    assert.strictEqual(creds.token, 'final_user_token');
    assert.strictEqual(creds.userId, 'final_user_id');
    assert.ok(creds.expiresAt > Date.now(), 'expiry should be tracked');
    // The ticket is single-use
    assert.strictEqual(api.riskTicket, null);
    assert.strictEqual(api.verifyId, null);
  });

  it('verifyDevice() emits credentialsUpdated with the fresh credentials', async function () {
    const api = createApiWithVerifyId();

    axios.get = async (reqUrl) => {
      if (reqUrl.includes('common/getConfig')) return { data: getConfigResponse };
      if (reqUrl.includes('user/loginByRiskVerify')) {
        return { data: { code: '0000', data: { uid: 'u', accessToken: 'a' } } };
      }
      if (reqUrl.includes('getAuthCode')) {
        return { data: { code: '0000', data: { authCode: 'ac' } } };
      }
      throw new Error(`unexpected GET ${reqUrl}`);
    };
    axios.post = async () => ({ data: { result: 'ok', token: 'tok', userId: 'uid' } });

    let emitted = null;
    api.on('credentialsUpdated', (c) => { emitted = c; });
    await api.verifyDevice('123456');
    assert.ok(emitted, 'credentialsUpdated should fire');
    assert.strictEqual(emitted.token, 'tok');
  });

  it('verifyDevice() throws InvalidVerificationCode on 1012, does NOT call loginByItToken and keeps the ticket for a retry', async function () {
    const api = createApiWithVerifyId();

    let postCalled = false;
    axios.get = async (reqUrl) => {
      if (reqUrl.includes('common/getConfig')) return { data: getConfigResponse };
      if (reqUrl.includes('user/loginByRiskVerify')) {
        return { data: { code: '1012', msg: 'invalid code' } };
      }
      throw new Error(`unexpected GET ${reqUrl}`);
    };
    axios.post = async () => { postCalled = true; return { data: { result: 'ok' } }; };

    await assert.rejects(
      api.verifyDevice(' 000000 '),
      (err) => {
        assert.ok(err instanceof InvalidVerificationCode, 'expected InvalidVerificationCode');
        assert.strictEqual(err.code, '1012');
        return true;
      }
    );
    assert.strictEqual(postCalled, false, 'loginByItToken must not be called on invalid code');
    assert.strictEqual(api.riskTicket, 'risk_ticket');
    assert.strictEqual(api.verifyId, 'verify_id');
  });

  [
    ['is null', null],
    ['is missing accessToken', { uid: 'verified_uid' }]
  ].forEach(([description, data]) => {
    it(`verifyDevice() throws if response data ${description}`, async function () {
      const api = createApiWithVerifyId();
      axios.get = async (reqUrl) => {
        if (reqUrl.includes('common/getConfig')) return { data: getConfigResponse };
        if (reqUrl.includes('user/loginByRiskVerify')) {
          return { data: { code: '0000', data } };
        }
        throw new Error(`unexpected GET ${reqUrl}`);
      };
      await assert.rejects(
        api.verifyDevice('123456'),
        /Unexpected verification response: missing uid or accessToken/
      );
    });
  });

  it('verifyDevice() throws if no code is provided', async function () {
    await assert.rejects(createApiWithVerifyId().verifyDevice('  '), /No verification code provided/);
  });

  it('requestDeviceVerificationCode()/verifyDevice() throw if connect() did not get a risk ticket', async function () {
    const api = new EcovacsAPI('deviceId123', 'de');
    await assert.rejects(api.requestDeviceVerificationCode(), /Call connect\(\) first/);
    await assert.rejects(api.verifyDevice('123456'), /Request an email verification code first/);
  });

  it('verifyDevice() throws if the verification code was not requested', async function () {
    await assert.rejects(createApiWithRiskTicket().verifyDevice('123456'), /Request an email verification code first/);
  });

  it('requestDeviceVerificationCode() throws if getConfig returns invalid JSON', async function () {
    const api = createApiWithRiskTicket();
    axios.get = async () => ({
      data: {
        code: '0000',
        data: [
          { key: 'PUBLIC.KEY.CONFIG', value: 'not-a-json-string' }
        ]
      }
    });
    await assert.rejects(
      api.requestDeviceVerificationCode(),
      /Failed to parse PUBLIC.KEY.CONFIG JSON value/
    );
  });

  it('requestDeviceVerificationCode() throws if getConfig value does not contain publicKey', async function () {
    const api = createApiWithRiskTicket();
    axios.get = async () => ({
      data: {
        code: '0000',
        data: [
          { key: 'PUBLIC.KEY.CONFIG', value: JSON.stringify({ notPublicKey: 'somekey' }) }
        ]
      }
    });
    await assert.rejects(
      api.requestDeviceVerificationCode(),
      /getConfig entry PUBLIC.KEY.CONFIG is missing the publicKey property/
    );
  });

  describe('ExampleClient non-interactive stdin prevention', function () {
    const ExampleClient = require('../example/lib/client');
    let originalIsTTY;
    let client;

    beforeEach(() => {
      originalIsTTY = process.stdin.isTTY;
      process.stdin.isTTY = false;
      client = new ExampleClient({
        ACCOUNT_ID: 'user@example.com',
        PASSWORD: 'password',
        COUNTRY_CODE: 'de'
      });
      // Mock client.api
      client.api = {
        connect: async () => {
          throw new DeviceVerificationRequired('verify device', '1013');
        },
        requestDeviceVerificationCode: async () => {
          throw new Error('Should not call requestDeviceVerificationCode');
        }
      };
    });

    afterEach(() => {
      if (originalIsTTY === undefined) {
        delete process.stdin.isTTY;
      } else {
        process.stdin.isTTY = originalIsTTY;
      }
    });

    it('connectWithDeviceVerification throws immediately and does not call requestDeviceVerificationCode if stdin is not TTY', async function () {
      await assert.rejects(
        client.connectWithDeviceVerification('user@example.com', 'password'),
        /Verification required, but stdin is not interactive \(not a TTY\)/
      );
    });

    it('promptForCode throws if stdin is not TTY', async function () {
      assert.throws(
        () => client.promptForCode('some question'),
        /stdin is not interactive \(not a TTY\)/
      );
    });
  });

  describe('Example settings validation', function () {
    let originalClientId;
    let originalDeviceId;

    beforeEach(() => {
      originalClientId = process.env.ECOVACS_CLIENT_DEVICE_ID;
      originalDeviceId = process.env.ECOVACS_DEVICE_ID;
    });

    afterEach(() => {
      if (originalClientId === undefined) {
        delete process.env.ECOVACS_CLIENT_DEVICE_ID;
      } else {
        process.env.ECOVACS_CLIENT_DEVICE_ID = originalClientId;
      }
      if (originalDeviceId === undefined) {
        delete process.env.ECOVACS_DEVICE_ID;
      } else {
        process.env.ECOVACS_DEVICE_ID = originalDeviceId;
      }
      delete require.cache[require.resolve('../example/settings')];
    });

    it('trims whitespace from ECOVACS_CLIENT_DEVICE_ID', function () {
      process.env.ECOVACS_CLIENT_DEVICE_ID = '  my-device-id \n';
      delete require.cache[require.resolve('../example/settings')];
      const settings = require('../example/settings');
      assert.strictEqual(settings.CLIENT_DEVICE_ID, 'my-device-id');
    });

    it('throws error for invalid characters in ECOVACS_CLIENT_DEVICE_ID', function () {
      process.env.ECOVACS_CLIENT_DEVICE_ID = 'invalid/device?id';
      delete require.cache[require.resolve('../example/settings')];
      assert.throws(() => {
        require('../example/settings');
      }, /ECOVACS_CLIENT_DEVICE_ID contains invalid characters/);
    });
  });
});
