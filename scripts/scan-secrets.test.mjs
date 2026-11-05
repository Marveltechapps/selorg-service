import assert from 'node:assert/strict';
import test from 'node:test';
import { credentialedMongoUriCount } from './scan-secrets.mjs';
import { requireMongoUri } from './lib/mongo-uri.mjs';

test('requireMongoUri reads only MONGODB_URI and fails when it is missing', () => {
  assert.throws(() => requireMongoUri({}), /MONGODB_URI is required/);
  assert.throws(() => requireMongoUri({ MONGODB_URI: '   ' }), /MONGODB_URI is required/);
  assert.throws(() => requireMongoUri({ MONGODB_URI: 'http://example.test/db' }), /must start with mongodb/);
  assert.equal(
    requireMongoUri({ MONGODB_URI: 'mongodb://127.0.0.1:27017/selorg_test' }),
    'mongodb://127.0.0.1:27017/selorg_test',
  );
});

test('flags a credentialed MongoDB URI without treating the password as output', () => {
  const uri = ['mongodb+srv://', 'dbuser:', 'FakePassword123', '@cluster.example.net/db'].join('');
  assert.equal(credentialedMongoUriCount(uri), 1);
  assert.equal(credentialedMongoUriCount('mongodb://127.0.0.1:27017/selorg'), 0);
  assert.equal(credentialedMongoUriCount(['mongodb+srv://user:', 'secret', '@host/db'].join('')), 0);
  assert.equal(credentialedMongoUriCount(['mongodb+srv://user:', 'p', '@host/db'].join('')), 0);
});
