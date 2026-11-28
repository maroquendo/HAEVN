import path from 'path';
import fs from 'fs';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function pwaAssetInjectorPlugin() {
  return {
    name: 'pwa-asset-injector',
    apply: 'build' as const,
    closeBundle() {
      const distDir = path.resolve(__dirname, 'dist');
      const swPath = path.resolve(distDir, 'sw.js');
      
      if (!fs.existsSync(swPath)) {
        console.warn('dist/sw.js not found, skipping asset injection');
        return;
      }
      
      // Get all files recursively under dist/assets
      const assetsDir = path.resolve(distDir, 'assets');
      let assetUrls: string[] = [];
      
      if (fs.existsSync(assetsDir)) {
        const files = fs.readdirSync(assetsDir);
        assetUrls = files.map(file => `./assets/${file}`);
      }
      
      // Standard urls to cache
      const coreUrls = [
        './',
        './index.html',
        './manifest.json',
        './apple-touch-icon.png'
      ];
      
      const allUrlsToCache = [...coreUrls, ...assetUrls];
      const cacheRevision = createHash('sha256')
        .update(allUrlsToCache.join('\n'))
        .digest('hex')
        .slice(0, 12);
      
      let swContent = fs.readFileSync(swPath, 'utf-8');
      
      const urlsArrayStr = `const urlsToCache = [\n  ${allUrlsToCache.map(url => `'${url}'`).join(',\n  ')}\n];`;
      
      // Regex to match the urlsToCache array
      const regex = /const urlsToCache = \[\s*[^\]]*\s*\];/;
      if (regex.test(swContent)) {
        swContent = swContent.replace(regex, urlsArrayStr);
        swContent = swContent.replace(
          /const CACHE_NAME = ['"][^'"]+['"];/,
          `const CACHE_NAME = 'haevn-static-${cacheRevision}';`
        );
        fs.writeFileSync(swPath, swContent, 'utf-8');
        console.log('Successfully injected PWA assets into dist/sw.js:', allUrlsToCache);
      } else {
        console.warn('Could not find urlsToCache array in sw.js to replace');
      }
    }
  };
}

// Every VITE_* value can be compiled into the public website bundle. Refuse to
// build or serve when a server-only credential has been given that prefix.
const SERVER_ONLY_CLIENT_VARIABLE = /^VITE_.*(GEMINI|RESEND|SECRET|PASSWORD|PRIVATE|PEPPER|SERVICE_ACCOUNT|ADMIN)/;

export const assertNoServerSecretsInClientEnv = (env: Record<string, string>) => {
  const offending = Object.keys(env).filter(name => SERVER_ONLY_CLIENT_VARIABLE.test(name) && env[name]);
  if (offending.length) {
    throw new Error(
      `Server-only credentials must not use the VITE_ prefix: ${offending.join(', ')}. ` +
      'Move them to backend secrets (for example GEMINI_API_KEY in the Hostinger runtime.env).'
    );
  }
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  assertNoServerSecretsInClientEnv(env);
  return {
    base: './', // Important for Capacitor - use relative paths
    build: {
      outDir: 'dist',
    },
    server: {
      port: 3000,
      host: '0.0.0.0',
      watch: {
        ignored: ['**/android/**', '**/execution/media/**', '**/.firebase/**']
      }
    },
    plugins: [react(), pwaAssetInjectorPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
      dedupe: ['react', 'react-dom'],
    }
  };
});
