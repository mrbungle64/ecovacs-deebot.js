'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const axios = require('axios').default;
const ecovacsDeebot = require('../index.js');
const { EcovacsAPI } = ecovacsDeebot;
const { getConfigResponse, decryptWithTestKey } = require('./helpers/auth');

describe('EcovacsAPI Extended tests', function () {
  let originalGet;
  let originalPost;
  let mockGetResponse;
  let mockPostResponse;
  let mockGetError;
  let mockPostError;

  beforeEach(() => {
    originalGet = axios.get;
    originalPost = axios.post;
    mockGetResponse = null;
    mockPostResponse = null;
    mockGetError = null;
    mockPostError = null;

    axios.get = async () => {
      if (mockGetError) {
        throw mockGetError;
      }
      return { data: mockGetResponse };
    };

    axios.post = async () => {
      if (mockPostError) {
        throw mockPostError;
      }
      return { data: mockPostResponse };
    };
  });

  afterEach(() => {
    axios.get = originalGet;
    axios.post = originalPost;
  });

  describe('getCountryName', function () {
    it('should return the correct country name for a known country code', function () {
      assert.strictEqual(new EcovacsAPI('deviceId123', 'cn').getCountryName(), 'China');
      assert.strictEqual(new EcovacsAPI('deviceId123', 'de').getCountryName(), 'Germany');
    });

    it('should return "unknown" for an invalid country code', function () {
      assert.strictEqual(new EcovacsAPI('deviceId123', 'xx').getCountryName(), 'unknown');
    });
  });

  describe('getContinent', function () {
    it('should return the correct continent for a known country code', function () {
      assert.strictEqual(new EcovacsAPI('deviceId123', 'cn').getContinent(), 'ww');
      assert.strictEqual(new EcovacsAPI('deviceId123', 'de').getContinent(), 'eu');
      assert.strictEqual(new EcovacsAPI('deviceId123', 'ru').getContinent(), 'ru');
    });

    it('should fall back to "ww" for an invalid country code', function () {
      assert.strictEqual(new EcovacsAPI('deviceId123', 'xx').getContinent(), 'ww');
    });
  });

  describe('getLoginPath', function () {
    it('should return the CN-specific login path for Chinese accounts', function () {
      const api = new EcovacsAPI('deviceId123', 'cn');
      assert.strictEqual(api.getLoginPath(), 'user/loginCheckMobile');
    });

    it('should return the standard login path for non-CN accounts', function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      assert.strictEqual(api.getLoginPath(), 'user/login');
    });
  });

  describe('getPortalPath', function () {
    it('should include ".cn" in the portal path for CN accounts', function () {
      const api = new EcovacsAPI('deviceId123', 'cn');
      assert.ok(api.getPortalPath('user/login').includes('.cn'),
        'CN portal path should contain .cn');
    });

    it('should include ".com" in the portal path for EU accounts', function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      assert.ok(api.getPortalPath('user/login').includes('.com'),
        'EU portal path should contain .com');
    });

    it('should use the openapi subdomain for getAuthCode path', function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      assert.ok(api.getPortalPath('user/getAuthCode').includes('openapi'),
        'getAuthCode portal path should use openapi subdomain');
    });
  });

  describe('mergeDeviceLists', function () {
    it('should correctly merge devices by did, assigning deviceNumber by position', function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      const deviceList = [
        { did: '1', name: 'Deebot 1' },
        { did: '2', name: 'Deebot 2' }
      ];
      const globalDeviceList = [
        { did: '2', name: 'Deebot 2 Global', class: 'yna5xi' },
        { did: '1', name: 'Deebot 1 Global', class: 'yna5xi' }
      ];
      const result = api.mergeDeviceLists(deviceList, globalDeviceList);
      assert.strictEqual(result[0].name, 'Deebot 1 Global');
      assert.strictEqual(result[0].deviceNumber, 0);
      assert.strictEqual(result[1].name, 'Deebot 2 Global');
      assert.strictEqual(result[1].deviceNumber, 1);
    });

    it('should return an empty list when both inputs are empty', function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      const result = api.mergeDeviceLists([], []);
      assert.deepStrictEqual(result, []);
    });

    it('should only include devices present in the primary deviceList', function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      const deviceList = [{ did: '1', name: 'Deebot 1' }];
      const globalDeviceList = [
        { did: '1', name: 'Deebot 1 Global', class: 'yna5xi' },
        { did: '99', name: 'Unknown Device', class: 'yna5xi' } // not in primary list
      ];
      const result = api.mergeDeviceLists(deviceList, globalDeviceList);
      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0].did, '1');
    });
  });

  describe('getVacBot', function () {
    it('should throw for XML legacy models', function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      assert.throws(() => api.getVacBot('user', 'host', 'res', 'token', { class: '123' }), /XML/);
    });

    it('should create a VacBot instance for 950-type models', function () {
      const VacBot = require('../library/vacBot');
      const api = new EcovacsAPI('deviceId123', 'de');
      const bot = api.getVacBot('user', 'host', 'res', 'token', { class: 'yna5xi' });
      assert.ok(bot instanceof VacBot, 'Expected a VacBot instance');
    });
  });

  describe('getVacBotObj', function () {
    it('should create a VacBot via the wrapper using stored uid and token', function () {
      const VacBot = require('../library/vacBot');
      const api = new EcovacsAPI('deviceId123', 'de');
      api.uid = 'user';
      api.user_access_token = 'token';
      const bot = api.getVacBotObj({ class: 'yna5xi' });
      assert.ok(bot instanceof VacBot, 'Expected a VacBot instance from getVacBotObj');
    });
  });

  describe('connect parameters validation', function () {
    it('should throw if no account ID provided', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      await assert.rejects(api.connect(null, 'pwd'), /No account ID/);
    });

    it('should throw if wrong country code', async function () {
      const api = new EcovacsAPI('deviceId123', 'xx');
      await assert.rejects(api.connect('user', 'pwd'), /Wrong or unknown country/);
    });
  });

  describe('callUserAuthApi', function () {
    it('should return result data when code is 0000', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      mockGetResponse = {
        code: '0000',
        data: { test: 'value' }
      };
      const data = await api.callUserAuthApi('user/login', { test: 1 });
      assert.deepStrictEqual(data, { test: 'value' });
    });

    it('should throw clear error on incorrect credentials code 1005', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      mockGetResponse = {
        code: '1005',
        msg: 'Incorrect'
      };
      await assert.rejects(api.callUserAuthApi('user/login', {}), /Incorrect account id or password/);
    });

    it('should log the failure message if response code is not 0000', async function () {
      const tools = require('../library/tools');
      const originalEnvLogInfo = tools.envLogInfo;
      const logged = [];
      tools.envLogInfo = (msg) => { logged.push(msg); };

      try {
        const api = new EcovacsAPI('deviceId123', 'de');
        mockGetResponse = {
          code: '1005',
          msg: 'account locked, try in 30 min'
        };
        await assert.rejects(api.callUserAuthApi('user/login', {}), /Incorrect account id or password/);
        assert.ok(logged.includes('auth response code: 1005'), 'should log auth response code');
        assert.ok(logged.includes('auth response message: account locked, try in 30 min'), 'should log auth response message');
      } finally {
        tools.envLogInfo = originalEnvLogInfo;
      }
    });

    it('should throw clear error on invalid authentication code 1010', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      mockGetResponse = {
        code: '1010',
        msg: 'Invalid'
      };
      await assert.rejects(api.callUserAuthApi('user/login', {}), /Incorrect account id or password/);
    });

    it('should throw generic failure code error', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      mockGetResponse = {
        code: '9999',
        msg: 'Unknown error'
      };
      await assert.rejects(api.callUserAuthApi('user/login', {}), /Failure code 9999/);
    });

    it('should handle API path getAuthCode correctly', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      mockGetResponse = {
        code: '0000',
        data: { authCode: 'xyz' }
      };
      const data = await api.callUserAuthApi('user/getAuthCode', {});
      assert.deepStrictEqual(data, { authCode: 'xyz' });
    });
  });

  describe('callPortalApi', function () {
    it('should return API response on success', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      mockPostResponse = {
        result: 'ok',
        data: 'success'
      };
      const response = await api.callPortalApi('path', 'func', {});
      assert.deepStrictEqual(response, { result: 'ok', data: 'success' });
    });

    it('should throw error when result is not success/ok', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      mockPostResponse = {
        result: 'fail',
        errno: 500,
        error: 'System error'
      };
      await assert.rejects(api.callPortalApi('path', 'func', {}), /Failure code 500/);
    });

    it('should reject on network error', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      mockPostError = new Error('Network timeout');
      await assert.rejects(
        api.callPortalApi('path', 'func', {}),
        /Network timeout/
      );
    });
  });

  describe('connect flow with successful API calls', function () {
    it('should complete the entire connect sequence', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');

      // We will mock the sequential calls made during connect():
      // 1. callVerificationApi('common/getConfig') (axios.get) -> returns the RSA public key
      // 2. callVerificationApi('user/login2') (axios.get) -> returns uid and accessToken
      // 3. callUserAuthApi('user/getAuthCode') (axios.get) -> returns authCode
      // 4. callPortalApi loginByItToken (axios.post) -> returns token (user_access_token) and userId
      let loginParams;
      axios.get = async (reqUrl, config) => {
        if (reqUrl.includes('common/getConfig')) {
          return { data: getConfigResponse };
        }
        if (reqUrl.includes('user/login2')) {
          loginParams = config.params;
          assert.ok(reqUrl.includes('/v2/private/'), 'login2 runs over the v2 private API');
          return { data: { code: '0000', data: { uid: 'mock_uid', accessToken: 'mock_access_token' } } };
        }
        return { data: { code: '0000', data: { authCode: 'mock_auth_code' } } };
      };

      axios.post = async () => {
        return {
          data: {
            result: 'ok',
            token: 'mock_user_access_token',
            userId: 'mock_user_id'
          }
        };
      };

      const status = await api.connect('user@example.com', 'plain_pwd');
      assert.strictEqual(status, 'ready');
      assert.strictEqual(api.uid, 'mock_user_id');
      assert.strictEqual(api.authCode, 'mock_auth_code');
      assert.strictEqual(api.user_access_token, 'mock_user_access_token');
      assert.strictEqual(decryptWithTestKey(loginParams.get('encryptAccount')), 'user@example.com');
      assert.strictEqual(decryptWithTestKey(loginParams.get('encryptPwd')), 'plain_pwd');
      assert.strictEqual(loginParams.get('password'), null, 'the password must not be sent unencrypted');
    });

    it('should throw DeviceVerificationRequired and keep the risk ticket on a HIGH_RISK login', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      axios.get = async (reqUrl) => {
        if (reqUrl.includes('common/getConfig')) {
          return { data: getConfigResponse };
        }
        return { data: { code: '0000', data: { loginResult: 'HIGH_RISK', riskTicket: 'risk_ticket' } } };
      };
      await assert.rejects(api.connect('user@example.com', 'plain_pwd'), EcovacsAPI.DeviceVerificationRequired);
      assert.strictEqual(api.riskTicket, 'risk_ticket');
    });

    it('should throw if a HIGH_RISK login carries no risk ticket', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      axios.get = async (reqUrl) => {
        if (reqUrl.includes('common/getConfig')) {
          return { data: getConfigResponse };
        }
        return { data: { code: '0000', data: { loginResult: 'HIGH_RISK' } } };
      };
      await assert.rejects(api.connect('user@example.com', 'plain_pwd'), /missing riskTicket/);
    });

    [
      ['PASSWORD_ERROR as invalid credentials', 'PASSWORD_ERROR', (err) => err instanceof EcovacsAPI.AuthError && /Incorrect account id or password/.test(err.message)],
      ['an unknown login result by name', 'MEDIUM_RISK', /missing uid or accessToken \(loginResult: MEDIUM_RISK\)/]
    ].forEach(([name, loginResult, expected]) => {
      it(`should report ${name}`, async function () {
        const api = new EcovacsAPI('deviceId123', 'de');
        axios.get = async (reqUrl) => {
          if (reqUrl.includes('common/getConfig')) {
            return { data: getConfigResponse };
          }
          return { data: { code: '0000', data: { loginResult } } };
        };
        await assert.rejects(api.connect('user@example.com', 'plain_pwd'), expected);
      });
    });

    it('should throw if no password is provided', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      await assert.rejects(api.connect('user@example.com', ''), /No password provided/);
    });

    [
      ['CN accounts', 'cn', '', 'user/loginCheckMobile'],
      ['yeedi accounts', 'de', 'yeedi.com', 'user/login']
    ].forEach(([name, country, authDomain, loginPath]) => {
      it(`should keep the legacy MD5 login for ${name}`, async function () {
        const api = new EcovacsAPI('deviceId123', country, '', authDomain);
        const requested = [];
        let loginParams;
        axios.get = async (reqUrl, config) => {
          requested.push(reqUrl);
          if (reqUrl.includes(loginPath)) {
            loginParams = config.params;
            return { data: { code: '0000', data: { uid: 'mock_uid', accessToken: 'mock_access_token' } } };
          }
          return { data: { code: '0000', data: { authCode: 'mock_auth_code' } } };
        };
        axios.post = async () => ({ data: { result: 'ok', token: 'mock_user_access_token', userId: 'mock_user_id' } });

        assert.strictEqual(await api.connect('user@example.com', 'plain_pwd'), 'ready');
        assert.strictEqual(loginParams.get('password'), EcovacsAPI.md5('plain_pwd'));
        assert.ok(!requested.some((u) => u.includes('common/getConfig') || u.includes('login2')), 'no login2 flow');
      });
    });
  });

  describe('getConfigProducts and getDevices', function () {
    it('should fetch config products', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      api.uid = 'user_id';
      api.user_access_token = 'token';
      mockPostResponse = {
        result: 'ok',
        data: { prod1: {} }
      };
      const prods = await api.getConfigProducts();
      assert.deepStrictEqual(prods, { prod1: {} });
    });

    it('should fetch devices list', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      api.uid = 'user_id';
      api.user_access_token = 'token';
      mockPostResponse = {
        result: 'ok',
        devices: [{ did: '1' }]
      };
      const devices = await api.getDevices();
      assert.deepStrictEqual(devices, [{ did: '1' }]);
    });

    it('should fetch merged devices list via devices()', async function () {
      const api = new EcovacsAPI('deviceId123', 'de');
      api.uid = 'user_id';
      api.user_access_token = 'token';
      
      let postCallCount = 0;
      axios.post = async () => {
        postCallCount++;
        if (postCallCount === 1) {
          // getDevices('GetDeviceList')
          return {
            data: {
              result: 'ok',
              devices: [{ did: '1', name: 'Dev 1' }]
            }
          };
        } else {
          // getDevices('GetGlobalDeviceList')
          return {
            data: {
              result: 'ok',
              devices: [{ did: '1', name: 'Dev 1 Global', class: 'yna5xi' }]
            }
          };
        }
      };

      const result = await api.devices();
      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0].name, 'Dev 1 Global');
    });
  });
});
