import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
import './index.css'
import App from './App.tsx'
import { networkState, readSimulatedOffline } from './lib/network'
import { db } from './db/dexie'

// Restore the offline simulator before any screen posts a bill, so a counter
// left in offline test mode does not grab a permanent invoice number on reload.
networkState.simulatedOffline = readSimulatedOffline()

// Exposed for diagnostics and automated end-to-end checks on a device.
;(window as unknown as { __sraDb: typeof db }).__sraDb = db

/**
 * Keep the app on the newest build without asking the shop to do anything.
 *
 * Every deployment used to need a closed tab or a cleared cache before the
 * change appeared, which is not a thing a busy counter will ever do. Now the
 * worker checks for a new version on its own and reloads the page once, at a
 * moment that will not interrupt typing.
 */
registerSW({
  immediate: true,
  onNeedRefresh() {
    // a new build is waiting; take it as soon as the tab is not mid-entry
    const apply = () => window.location.reload()
    if (document.visibilityState === 'visible') {
      // give the user a beat so a half-typed bill is not lost silently
      setTimeout(() => {
        if (document.visibilityState === 'visible') apply()
      }, 1500)
    } else {
      document.addEventListener('visibilitychange', function once() {
        document.removeEventListener('visibilitychange', once)
        apply()
      })
    }
  },
})

// and check again every few minutes, so a phone left open all day stays current
setInterval(() => {
  void navigator.serviceWorker?.getRegistration().then((reg) => reg?.update())
}, 5 * 60 * 1000)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
