import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The pages of the console. The daemon serves what this builds.
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    modulePreload: { polyfill: false }, // an inline script, which the pages' policy forbids
    assetsInlineLimit: 0,
  },
});
