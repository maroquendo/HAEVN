import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const testRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testRoot, '../..');
const mockedModules = new Set(['firebase', 'familyApi', 'dataRepository', 'notificationService'].map(name => path.join(repoRoot, 'services', name)));

// The fixture is served only by this separate test configuration. Production
// builds never import these adapters or acquire a test authentication path.
export default defineConfig({
  root: testRoot,
  publicDir: path.join(repoRoot, 'public'),
  plugins: [{ name: 'isolated-browser-fixtures', enforce: 'pre', resolveId(source, importer) {
    if (source === 'firebase/auth') return path.join(testRoot, 'fixture-services.ts');
    if (importer && source.startsWith('.')) {
      const resolved = path.resolve(path.dirname(importer.split('?')[0]), source).replace(/\.ts$/, '');
      if (mockedModules.has(resolved)) return path.join(testRoot, 'fixture-services.ts');
    }
  } }, react()],
  define: {
    'import.meta.env.VITE_API_BASE_URL': JSON.stringify('http://127.0.0.1:3100'),
    'import.meta.env.VITE_MEDIA_API_URL': JSON.stringify('http://127.0.0.1:3100'),
  },
  server: { fs: { allow: [repoRoot] } },
});
