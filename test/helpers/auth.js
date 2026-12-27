'use strict';

const assert = require('assert');
const crypto = require('crypto');

// A throwaway RSA keypair so the tests can decrypt the `encryptAccount` /
// `encryptPwd` / `encryptEmail` values the library produces and assert that
// they round-trip.
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicKeyBase64Der = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

/** The `common/getConfig` response carrying the (test) RSA public key. */
const getConfigResponse = {
  code: '0000',
  data: [
    { key: 'SOME.OTHER.KEY', value: 'ignored' },
    { key: 'PUBLIC.KEY.CONFIG', value: JSON.stringify({ publicKey: publicKeyBase64Der }) }
  ]
};

/**
 * Decrypt a value that was encrypted with the test public key.
 * Node refuses RSA_PKCS1_PADDING for private decryption unless OpenSSL supports
 * implicit rejection (OpenSSL >= 3.2, i.e. not Node 22.15), so decrypt raw and
 * strip the PKCS#1 v1.5 padding (00 02 <non-zero bytes> 00 <message>) by hand.
 * @param {string} base64Cipher - the base64 ciphertext
 * @returns {string} the plaintext
 */
function decryptWithTestKey(base64Cipher) {
  const block = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_NO_PADDING },
    Buffer.from(base64Cipher, 'base64')
  );
  assert.deepStrictEqual([block[0], block[1]], [0, 2], 'expected a PKCS#1 v1.5 encryption block');
  return block.subarray(block.indexOf(0, 2) + 1).toString('utf8');
}

module.exports = { getConfigResponse, decryptWithTestKey };
