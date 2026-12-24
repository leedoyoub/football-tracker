// Durable data keys are independent of the release and derived engine versions.
export const STORAGE_KEY = 'football-tracker-v1'
export const LEGACY_STORAGE_KEYS = ['football-tracker-data', 'football-tracker', 'football-tracker-v2'] as const
export const BACKUP_KEY = 'football-tracker-v1-backup'
export const EMERGENCY_PREFIX = 'football-tracker-emergency-'
export const MAX_SNAPSHOTS = 5

export const recoveryKeys = [
  [BACKUP_KEY, 'backup'],
  ...Array.from({ length: MAX_SNAPSHOTS }, (_, i) => [`${EMERGENCY_PREFIX}${i + 1}`, `snapshot-${i + 1}`]),
  ...LEGACY_STORAGE_KEYS.map((key, i) => [key, `legacy-${i + 1}`]),
]
