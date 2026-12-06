import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { networkState, readSimulatedOffline } from './lib/network'
import { db } from './db/dexie'

// Restore the offline simulator before any screen posts a bill, so a counter
// left in offline test mode does not grab a permanent invoice number on reload.
networkState.simulatedOffline = readSimulatedOffline()

// Exposed for diagnostics and automated end-to-end checks on a device.
;(window as unknown as { __sraDb: typeof db }).__sraDb = db

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
