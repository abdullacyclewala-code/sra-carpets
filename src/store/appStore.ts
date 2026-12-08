import { create } from 'zustand'
import type { BusinessSettings, Location, StaffLimit, StaffMember } from '../types/domain'
import { DEFAULT_SETTINGS } from '../db/dexie'
import { networkState, readSimulatedOffline, persistSimulatedOffline } from '../lib/network'
import { writeStoredSession } from '../lib/session'

interface Toast {
  id: number
  kind: 'success' | 'error' | 'info' | 'warning'
  message: string
}

interface AppState {
  booted: boolean
  currentStaff: StaffMember | null
  currentLocation: Location | null
  accessibleLocations: Location[]
  limits: StaffLimit | null
  settings: BusinessSettings
  online: boolean
  syncProblem: { kind: 'signin' | 'pull' | 'network'; message: string; at: number } | null
  simulatedOffline: boolean
  toasts: Toast[]
  sidebarOpen: boolean

  setBooted: (v: boolean) => void
  setSession: (input: {
    staff: StaffMember | null
    location: Location | null
    locations: Location[]
    limits: StaffLimit | null
  }) => void
  setLocation: (location: Location | null) => void
  setSettings: (settings: BusinessSettings) => void
  setOnline: (online: boolean) => void
  setSyncProblem: (p: { kind: 'signin' | 'pull' | 'network'; message: string; at: number } | null) => void
  setSimulatedOffline: (v: boolean) => void
  toast: (kind: Toast['kind'], message: string) => void
  dismissToast: (id: number) => void
  setSidebarOpen: (v: boolean) => void
}

let toastSeq = 0

export const useAppStore = create<AppState>((set, get) => ({
  booted: false,
  currentStaff: null,
  currentLocation: null,
  accessibleLocations: [],
  limits: null,
  settings: DEFAULT_SETTINGS,
  online: typeof navigator !== 'undefined' ? navigator.onLine : true,
  syncProblem: null,
  simulatedOffline: typeof localStorage !== 'undefined' ? readSimulatedOffline() : false,
  toasts: [],
  sidebarOpen: false,

  setBooted: (v) => set({ booted: v }),
  setSession: ({ staff, location, locations, limits }) => {
    writeStoredSession(staff, location?.id ?? null)
    // a null staff means "signed out": nothing about the old session may
    // survive, or the next person silently inherits the owner's access
    if (!staff) {
      set({ currentStaff: null, currentLocation: null, accessibleLocations: [], limits: null })
      return
    }
    set({ currentStaff: staff, currentLocation: location, accessibleLocations: locations, limits })
  },
  setLocation: (location) => {
    writeStoredSession(get().currentStaff, location?.id ?? null)
    set({ currentLocation: location })
  },
  setSettings: (settings) => set({ settings }),
  setOnline: (online) => set({ online }),
  setSyncProblem: (syncProblem) => set({ syncProblem }),
  setSimulatedOffline: (v) => {
    networkState.simulatedOffline = v
    persistSimulatedOffline(v)
    set({ simulatedOffline: v })
  },
  toast: (kind, message) => {
    const id = ++toastSeq
    set({ toasts: [...get().toasts, { id, kind, message }] })
    window.setTimeout(() => {
      set({ toasts: get().toasts.filter((t) => t.id !== id) })
    }, 5000)
  },
  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
  setSidebarOpen: (v) => set({ sidebarOpen: v }),
}))

export function isOwner(): boolean {
  return useAppStore.getState().currentStaff?.role === 'owner'
}

export function canSeeProfit(): boolean {
  return useAppStore.getState().currentStaff?.role === 'owner'
}
