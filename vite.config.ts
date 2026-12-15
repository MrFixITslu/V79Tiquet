import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), {
      name: 'v79-approved-tiquet-visual-overrides',
      transformIndexHtml: {
        order: 'post',
        handler(html) {
          return html.replace('</head>', '<link rel="stylesheet" href="/assets/v79-flat-v1.css?v=client-portal-contrast-20261205">\n<link rel="stylesheet" href="/brand/official/v1/native-consumers-v2.css">\n</head>');
        },
      },
    }],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
