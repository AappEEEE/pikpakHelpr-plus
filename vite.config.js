import { defineConfig } from 'vite';
import { version } from './package.json';
import vue from '@vitejs/plugin-vue';
import monkey, { cdn } from 'vite-plugin-monkey';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    monkey({
      entry: 'src/main.js',
      userscript: {
        version,
        icon: 'https://www.google.com/s2/favicons?sz=64&domain=mypikpak.com',
        namespace: 'http://tampermonkey.net/',
        match: ['https://mypikpak.com/*'],
        author: 'jdysya',
        grant: ['unsafeWindow', 'GM_xmlhttpRequest', 'GM_getValue', 'GM_setValue'],
        connect: ['api-drive.mypikpak.com'],
        license: 'MIT',
        runAt: 'document-start',
        name: 'pikpak助手plus',
        description: 'PikPak 网盘助手增强版：登录/匿名分享直链、下载失败一次自动恢复、刷新后按需手动重试、精准清理临时副本、Aria2/Motrix/MDM 与账号额度',
        updateURL: 'https://github.com/AappEEEE/pikpakHelpr-plus/releases/latest/download/pikpakhelperplus.user.js',
        downloadURL: 'https://github.com/AappEEEE/pikpakHelpr-plus/releases/latest/download/pikpakhelperplus.user.js'
      },
      build: {
        externalGlobals: {
          vue: cdn.jsdelivr('Vue', 'dist/vue.global.prod.js'),
        },
      },
    }),
  ],
});
