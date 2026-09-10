// Read-only migration backup. Output contains private records and password hashes.
// Run with a protected absolute --output path; never write this file into source control.
const fs = require('node:fs');
const path = require('node:path');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');

const output = process.argv[process.argv.indexOf('--output') + 1];
if (!process.argv.includes('--output') || !path.isAbsolute(output)) throw new Error('A protected absolute --output path is required.');
const encode = value => {
  if (value instanceof Timestamp) return { __haevn_type__: 'timestamp', seconds: value.seconds, nanoseconds: value.nanoseconds };
  if (value instanceof Date) return { __haevn_type__: 'timestamp', seconds: Math.floor(value.getTime() / 1000), nanoseconds: value.getMilliseconds() * 1e6 };
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error('Unrecognized legacy data type; export aborted.');
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
  }
  return value;
};
(async () => {
  if (!getApps().length) initializeApp({ credential: cert(process.env.FIREBASE_ADMIN_KEY_FILE || '/run/secrets/firebase-admin.json') });
  const database = getFirestore();
  const users = [];
  let cursor;
  do {
    const page = await getAuth().listUsers(1000, cursor);
    users.push(...page.users.map(user => user.toJSON()));
    cursor = page.pageToken;
    if (users.length > 100000) throw new Error('Account export limit exceeded.');
  } while (cursor);
  const documents = [];
  const collectionCounts = {};
  const visit = async (collection, depth = 0) => {
    if (depth > 10) throw new Error('Legacy nesting limit exceeded.');
    const references = await collection.listDocuments();
    for (const reference of references) {
      const snapshot = await reference.get();
      if (snapshot.exists) {
        documents.push({ path: reference.path, data: encode(snapshot.data()) });
        collectionCounts[collection.id] = (collectionCounts[collection.id] || 0) + 1;
        if (documents.length > 100000) throw new Error('Document export limit exceeded.');
      }
      for (const nested of await reference.listCollections()) await visit(nested, depth + 1);
    }
  };
  for (const collection of await database.listCollections()) await visit(collection);
  const serialized = JSON.stringify({ format: 'haevn-legacy-export-v1', exportedAt: new Date().toISOString(), users, documents });
  if (Buffer.byteLength(serialized) > 100 * 1024 * 1024) throw new Error('Export size limit exceeded.');
  fs.writeFileSync(output, serialized, { mode: 0o600, flag: 'wx' });
  const families = documents.filter(document => /^families\/[^/]+$/.test(document.path));
  console.log(JSON.stringify({ users: users.length, passwordHashes: users.filter(user => user.passwordHash).length,
    documents: documents.length, bytes: Buffer.byteLength(serialized), collectionCounts,
    familySchemaVersions: families.map(item => item.data.schemaVersion || 1),
    ownerProviders: families.map(item => users.find(user => user.uid === item.data.ownerId)?.providerData.map(provider => provider.providerId) || []),
  }));
  await database.terminate();
})().catch(() => { console.error('Legacy backup failed; no credentials or private records were printed.'); process.exitCode = 1; });
