#!/usr/bin/env node

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const fingerprint = String(process.env.ANDROID_APP_LINK_SHA256_CERT_FINGERPRINT || '')
  .trim()
  .toUpperCase();
if (!/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)) {
  throw new Error('ANDROID_APP_LINK_SHA256_CERT_FINGERPRINT must be the 32-byte SHA-256 signing-certificate fingerprint.');
}

const outputArgument = process.argv.find(argument => argument.startsWith('--output='));
const outputPath = resolve(outputArgument?.slice('--output='.length) || 'public/.well-known/assetlinks.json');
const assetLinks = [{
  relation: ['delegate_permission/common.handle_all_urls'],
  target: {
    namespace: 'android_app',
    package_name: 'com.haevn.app',
    sha256_cert_fingerprints: [fingerprint],
  },
}];

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(assetLinks, null, 2)}\n`, 'utf8');
console.log(`Wrote verified Android App Links metadata to ${outputPath}`);
