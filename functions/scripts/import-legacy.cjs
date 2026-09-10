// Run in an isolated candidate container. Private exports stay outside releases.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { localDatabase } = require('../lib/admin');
const { decodeValue, encodeValue } = require('../lib/postgres');
const { initializeLocalAuth, importFirebaseUsers, authPool, closeLocalAuth } = require('../lib/localAuth');

const input = process.argv[process.argv.indexOf('--input') + 1];
if (!process.argv.includes('--input') || !path.isAbsolute(input)) throw new Error('A protected absolute --input path is required.');
(async () => {
  const source = JSON.parse(fs.readFileSync(input, 'utf8').replace(/^\uFEFF/, ''));
  if (source.format !== 'haevn-legacy-export-v1' || !Array.isArray(source.users) || !Array.isArray(source.documents)) throw new Error('Unrecognized source export.');
  if (source.documents.some(item => !/^(?:[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+)(?:\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+)*$/.test(item.path))) throw new Error('A source document path needs review.');
  if (new Set(source.documents.map(item => item.path)).size !== source.documents.length) throw new Error('Duplicate source document paths.');
  await localDatabase.initialize();
  await initializeLocalAuth();
  if (process.argv.includes('--import')) {
    const existing = await localDatabase.pool.query('SELECT COUNT(*) AS count FROM haevn_documents');
    if (Number(existing.rows[0].count)) throw new Error('Document import requires an empty destination.');
    await importFirebaseUsers(source.users);
    await localDatabase.runTransaction(async transaction => {
      for (const document of source.documents) transaction.create(localDatabase.doc(document.path), decodeValue(document.data));
    });
  }
  const accounts = await authPool().query('SELECT id FROM haevn_auth_user ORDER BY id');
  if (!isDeepStrictEqual(accounts.rows.map(item => item.id).sort(), source.users.map(item => item.uid || item.localId).sort())) throw new Error('Imported account identifiers differ from the source.');
  const docs = await localDatabase.pool.query('SELECT path FROM haevn_documents ORDER BY path');
  if (!isDeepStrictEqual(docs.rows.map(item => item.path).sort(), source.documents.map(item => item.path).sort())) throw new Error('Imported document identifiers differ from the source.');
  for (const document of source.documents) {
    const imported = await localDatabase.doc(document.path).get();
    if (!isDeepStrictEqual(encodeValue(imported.data()), document.data)) throw new Error('An imported record differs from its source.');
  }
  const credentials = await authPool().query('SELECT "providerId",COUNT(*)::int AS count FROM haevn_auth_account GROUP BY "providerId"');
  console.log(JSON.stringify({ verified: true, accounts: accounts.rowCount, documents: docs.rowCount, providers: credentials.rows }));
})().catch(() => { console.error('Migration verification failed. Existing source remains intact; investigate privately before switching.'); process.exitCode = 1; })
  .finally(async () => { await localDatabase.terminate(); await closeLocalAuth(); });
