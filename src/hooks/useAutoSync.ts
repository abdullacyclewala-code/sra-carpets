import { useEffect, useRef } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/dexie'
import { runSync } from '../services/syncEngine'
import { useAppStore } from '../store/appStore'

/**
 * Keeps the cloud in step on its own, so nobody has to remember the refresh button.
 *
 * Three moments are enough to cover real shop life:
 *   1. a few seconds after something is saved        (debounced, so a bulk paste
 *      of 50 products goes up as one sync, not fifty)
 *   2. when the phone comes back online
 *   3. when the user returns to the app after using something else
 *
 * It never runs while another sync is in flight, and a failure is silent - the
 * change stays in the outbox and the next trigger tries again. The counter badge
 * is the honest indicator of what has not landed yet.
 */

const DEBOUNCE_MS = 5000
const TICK_MS = 60_000

/**
 * Why the last sync did nothing, in words the shop can act on.
 *
 * Exported through the store because an empty Stock screen has to be able to
 * tell the difference between "nothing new" and "this phone is not connected
 * to the shop any more".
 */
export interface SyncProblem {
  kind: 'signin' | 'pull' | 'network'
  message: string
  at: number
}

export function useAutoSync() {
  const staff = useAppStore((s) => s.currentStaff)
  const toast = useAppStore((s) => s.toast)

  const pending = useLiveQuery(
    () => db.sync_outbox.where('status').anyOf('pending', 'failed').count(),
    [],
    0
  )

  const running = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const announced = useRef(false)

  const syncNow = useRef(async (reason: 'change' | 'online' | 'resume' | 'tick') => {
    if (running.current) return
    if (!useAppStore.getState().online) return
    if (!staff) return
    if (typeof navigator !== 'undefined' && !navigator.onLine) return

    running.current = true
    try {
      const res = await runSync()
      const sent = res.synced ?? 0
      const got = res.pulled ?? 0

      if (res.needsSignIn) {
        useAppStore.getState().setSyncProblem({
          kind: 'signin',
          message: 'This phone is not signed in to the shop cloud, so nothing can come in or go out.',
          at: Date.now(),
        })
      } else if (res.pullError) {
        useAppStore.getState().setSyncProblem({ kind: 'pull', message: res.pullError, at: Date.now() })
      } else {
        useAppStore.getState().setSyncProblem(null)
      }
      if (sent > 0 || got > 0) {
        // only speak up for a deliberate change; background pulls stay quiet
        if (reason === 'change' && sent > 0) {
          toast('success', `Saved to cloud${got > 0 ? ` and received ${got}` : ''}.`)
        }
      }
      announced.current = false
    } catch {
      // Stays in the outbox. The next trigger retries - never lose the user's work
      // by retrying in a loop.
    } finally {
      running.current = false
    }
  })

  // 1. something was saved
  useEffect(() => {
    if (!staff) return
    if (pending === 0) return
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void syncNow.current('change'), DEBOUNCE_MS)
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [pending, staff])

  // 2. back online
  useEffect(() => {
    if (!staff) return
    const onOnline = () => void syncNow.current('online')
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [staff])

  // 3. back in the app, and a slow heartbeat for long sessions
  useEffect(() => {
    if (!staff) return
    const onVisible = () => {
      if (document.visibilityState === 'visible') void syncNow.current('resume')
    }
    document.addEventListener('visibilitychange', onVisible)
    const id = setInterval(() => void syncNow.current('tick'), TICK_MS)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      clearInterval(id)
    }
  }, [staff])

  // an honest word when something keeps failing
  useEffect(() => {
    if (pending > 0 && !announced.current) {
      announced.current = true
    }
  }, [pending])
}
