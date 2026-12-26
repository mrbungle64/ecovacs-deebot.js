// noinspection SpellCheckingInspection

exports.AUTH_GL_API = 'https://gl-{country}-api.{domain}/v1/private/{country}/{lang}/{deviceId}/{appCode}/{appVersion}/{channel}/{deviceType}';
exports.AUTH_GL_OPENAPI = 'https://gl-{country}-openapi.{domain}/v1/global/auth/getAuthCode';
exports.AUTH_GL_LOGIN = 'https://gl-{country}-api.{domain}/v2/private/{country}/{lang}/{deviceId}/{appCode}/{appVersion}/{channel}/{deviceType}';

exports.REALM = 'ecouser.net';
exports.PORTAL_ECOUSER_API = 'https://api-app.dc-{continent}.ww.ecouser.net/api';
exports.PORTAL_ECOUSER_API_LEGACY = 'https://portal-{continent}.ecouser.net/api';
exports.PORTAL_ECOUSER_API_CN = 'https://portal.ecouser.net/api';

exports.APP_ECOUSER_API = 'https://portal-{continent}.ecouser.net/app';
exports.APP_ECOUSER_API_CN = 'https://portal.ecouser.net/app';

exports.USER_API_PATH = 'users/user.do';
// Legacy MD5 password login (still used for CN and yeedi accounts)
exports.USER_LOGIN_PATH = 'user/login';
// Encrypted-credentials login with e-mail risk verification (all other accounts)
exports.USER_LOGIN2_PATH = 'user/login2';
exports.USER_LOGIN_RISK_VERIFY_PATH = 'user/loginByRiskVerify';
exports.USER_GETAUTHCODE_PATH = 'user/getAuthCode';

// Login errors that a retry with the same credentials cannot resolve: wrong
// credentials, or the legacy login (CN / yeedi) being refused with '1013'.
exports.PERMANENT_LOGIN_ERROR_CODES = ['PASSWORD_ERROR', '1005', '1010', '1013'];

// Login 2 / risk verification endpoints. They run over the private-API host
// with a distinct app version.
exports.VERIFY_APP_VERSION = '3.14.0';
exports.VERIFY_GETCONFIG_PATH = 'common/getConfig';
exports.VERIFY_SENDEMAIL_PATH = 'user/sendEmailVerifyCode';
exports.VERIFY_PUBLIC_KEY_CONFIG_KEY = 'PUBLIC.KEY.CONFIG';

exports.IOT_DEVMANAGER_PATH = 'iot/devmanager.do';

exports.CLEANLOGS_PATH = 'lg/log.do';
exports.CLEAN_RESULT_API = 'dln/api/log/clean_result/list';

// Ecovacs
exports.AUTH_DOMAIN = 'ecovacs.com';
exports.AUTH_USERLOGIN_SECRET = '6c319b2a5cd3e66e39159c2e28f2fce9';
exports.AUTH_USERLOGIN_AUTH_APPKEY = '1520391301804';
exports.AUTH_GETAUTH_SECRET = '77ef58ce3afbe337da74aa8c5ab963a9';
exports.AUTH_GETAUTH_AUTH_APPKEY = '1520391491841';

// yeedi
exports.AUTH_DOMAIN_YD = 'yeedi.com';
exports.AUTH_USERLOGIN_SECRET_YD = 'ed5b3dd9a0253de7d90305d077eb5fee';
exports.AUTH_USERLOGIN_AUTH_APPKEY_YD = '1581917520081';
exports.AUTH_GETAUTH_SECRET_YD = '304a71592690995b2bb304e66b5ddee6';
exports.AUTH_GETAUTH_AUTH_APPKEY_YD = '1581923437995';

exports.APP_ID = "ecovacs";
exports.APP_ID_GLOBAL = "ecovacs";
exports.APP_ID_YEEDI = "yeedi";
exports.APP_SK = "2ea31cf06e6711eaa0aff7b9558a534e";
exports.APP_SK_GLOBAL = "2ea31cf06e6711eaa0aff7b9558a534e";
exports.APP_SK_YEEDI = "8b611ff06e6211eab47193426edbdb27";

exports.CRC_EMPTY_PIECE = "1295764014";

// Fallback access-token validity (7 days in ms) when the API omits the `last` field
exports.TOKEN_DEFAULT_VALIDITY_MS = 604800000;

// Refresh the access token this long before it expires (capped at half the
// validity), leaving time for retries or a device re-verification
exports.TOKEN_REFRESH_MARGIN_MS = 86400000;

// Format version of the object returned by EcovacsAPI.getAccountSession()
exports.ACCOUNT_SESSION_VERSION = 1;