import { StrictMode, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { StoreProvider } from './store'
import { StartupBoundary, StartupModeProvider } from './components/StartupBoundary'
import { AuthProvider } from './lib/auth'
import { APP_VERSION } from './config'

for (const eventName of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(eventName, event => event.preventDefault(), { passive: false })
}

export function Tracker() {
  useLayoutEffect(() => { window.__footballTrackerMarkMounted?.() }, [])
  return <StartupModeProvider>
    <StartupBoundary>
      <AuthProvider>
        <StoreProvider>
          <StartupBoundary><App /></StartupBoundary>
        </StoreProvider>
      </AuthProvider>
    </StartupBoundary>
  </StartupModeProvider>
}

try {
  const root = document.getElementById('root')
  if (!root) throw new Error('Missing application root')
  const release = document.querySelector<HTMLMetaElement>('meta[name="football-tracker-release"]')?.content
  if (release && release !== APP_VERSION) window.__footballTrackerBootError?.('APP_VERSION_MISMATCH')
  else createRoot(root).render(<StrictMode><Tracker /></StrictMode>)
} catch {
  window.__footballTrackerBootError?.('APP_MOUNT_FAILED')
}
