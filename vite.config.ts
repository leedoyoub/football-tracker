import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { build, defineConfig, type Plugin } from 'vite'
import { APP_VERSION } from './src/config.ts'

function startupRecovery(release: boolean): Plugin {
  let recoveryScript: Promise<string> | undefined
  return {
    name: 'football-tracker-startup-recovery',
    transformIndexHtml: {
      order: 'post',
      async handler(html) {
        // An isolated IIFE keeps backup validation available even if the app's
        // entire module graph is missing. Embed it in the offline document.
        recoveryScript ??= build({
          configFile: false,
          publicDir: false,
          logLevel: 'warn',
          define: { __FOOTBALL_TRACKER_RELEASE__: JSON.stringify(release) },
          build: {
            target: 'es2020', write: false,
            lib: { entry: fileURLToPath(new URL('./src/standaloneRecovery.ts', import.meta.url)), formats: ['iife'], name: 'FootballTrackerRecovery' },
          },
        }).then(result => {
          const output = Array.isArray(result) ? result[0] : result
          const chunk = 'output' in output && output.output.find(item => item.type === 'chunk')
          if (!chunk || chunk.type !== 'chunk') throw new Error('Missing standalone recovery script')
          return chunk.code.replace(/<\/script/gi, '<\\/script')
        })
        const script = await recoveryScript
        return html.replace('__TRACKER_VERSION__', APP_VERSION).replace('/* INLINE_STARTUP_RECOVERY */', () => script)
      },
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        this.emitFile({ type: 'asset', fileName: 'app-release.json', source: JSON.stringify({
          version: APP_VERSION,
          assets: Object.keys(bundle).filter(name => name.startsWith('assets/') && /\.(js|css)$/.test(name)),
        }) })
      },
    },
  }
}

export default defineConfig(({ mode, command }) => ({
  base: '/football-tracker/',
  build: { target: 'es2020' },
  define: { __FOOTBALL_TRACKER_DEV__: JSON.stringify(mode === 'development') },
  plugins: [react(), tailwindcss(), startupRecovery(command === 'build')],
}))
