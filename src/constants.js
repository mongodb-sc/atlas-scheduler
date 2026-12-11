'use strict';

const DEFAULT_CONFIG = {
  dryRun: true,
  windowMinutes: 15,
  catchUpWindowMinutes: 60,
  atlasApiVersion: '2025-03-12',
  authMode: 'auto', // 'auto' | 'oauth' | 'digest'
  includedProjectIds: [],
  excludedProjectIds: [],
  excludedClusterNames: [],
  protectedTags: [
    { key: 'environment', value: 'production' },
    { key: 'env', value: 'prod' }
  ],
  protectedTagMode: 'block_pause', // 'block_all' | 'block_pause' | 'none'
  blockedPatchPaths: [
    'terminationProtectionEnabled',
    'mongoDBMajorVersion',
    'encryptionAtRestProvider',
    'paused'
  ],
  blockDisablingBackups: true,
  maxInstanceSize: 'M80',
  maxDiskSizeGB: 2048,
  autoCleanupOneTimeTags: true,
  blackoutWindows: [],
  defaultTimezone: 'UTC',
  dailyDigestEnabled: true,
  dailyDigestHour: 9,
  auditRetentionDays: 90,
  webhookMode: 'actions_and_errors', // 'errors_only' | 'actions_and_errors' | 'all' | 'off'
  webhookChannel: 'auto', // 'auto' | 'slack' | 'google_chat' | 'teams' | 'discord' | 'generic'
  // ISO timestamp of the runtime client secret stored in ATLAS_CLIENT_SECRET.
  // The installer and upgrader set this from Atlas. Null until then, and no reminder is sent.
  clientSecretExpiresAt: null,
  clientSecretReminderDays: 30,
  maxRuntimeSeconds: 240,
  stateDbName: 'atlas_scheduler',
  stateServiceName: 'mongodb-atlas'
};

// Curated Atlas App Services / Triggers supported regions + Atlas cluster region mapping & approx coordinates
const APP_SERVICES_REGIONS = [
  // AWS
  { id: 'aws-us-east-1', provider: 'AWS', location: 'US-VA', atlasRegion: 'US_EAST_1', label: 'AWS — N. Virginia (us-east-1)', lat: 39.04, lon: -77.49 },
  { id: 'aws-us-east-2', provider: 'AWS', location: 'US-VA', atlasRegion: 'US_EAST_2', label: 'AWS — Ohio (us-east-2)', lat: 40.42, lon: -82.91 },
  { id: 'aws-us-west-2', provider: 'AWS', location: 'US-OR', atlasRegion: 'US_WEST_2', label: 'AWS — Oregon (us-west-2)', lat: 45.84, lon: -119.70 },
  { id: 'aws-eu-west-1', provider: 'AWS', location: 'IE', atlasRegion: 'EU_WEST_1', label: 'AWS — Ireland (eu-west-1)', lat: 53.35, lon: -6.26 },
  { id: 'aws-eu-west-2', provider: 'AWS', location: 'IE', atlasRegion: 'EU_WEST_2', label: 'AWS — London (eu-west-2)', lat: 51.51, lon: -0.13 },
  { id: 'aws-eu-central-1', provider: 'AWS', location: 'DE-FF', atlasRegion: 'EU_CENTRAL_1', label: 'AWS — Frankfurt (eu-central-1)', lat: 50.11, lon: 8.68 },
  { id: 'aws-ap-south-1', provider: 'AWS', location: 'IN-MB', atlasRegion: 'AP_SOUTH_1', label: 'AWS — Mumbai (ap-south-1)', lat: 19.08, lon: 72.88 },
  { id: 'aws-ap-southeast-1', provider: 'AWS', location: 'SG', atlasRegion: 'AP_SOUTHEAST_1', label: 'AWS — Singapore (ap-southeast-1)', lat: 1.35, lon: 103.82 },
  { id: 'aws-ap-southeast-2', provider: 'AWS', location: 'AU', atlasRegion: 'AP_SOUTHEAST_2', label: 'AWS — Sydney (ap-southeast-2)', lat: -33.87, lon: 151.21 },
  { id: 'aws-sa-east-1', provider: 'AWS', location: 'BR-SP', atlasRegion: 'SA_EAST_1', label: 'AWS — São Paulo (sa-east-1)', lat: -23.55, lon: -46.63 },
  // Azure
  { id: 'azure-eastus2', provider: 'AZURE', location: 'US-VA', atlasRegion: 'US_EAST_2', label: 'Azure — East US 2 (eastus2)', lat: 36.67, lon: -78.39 },
  { id: 'azure-westus', provider: 'AZURE', location: 'US-OR', atlasRegion: 'US_WEST', label: 'Azure — West US (westus)', lat: 37.78, lon: -122.42 },
  { id: 'azure-westeurope', provider: 'AZURE', location: 'DE-FF', atlasRegion: 'EUROPE_WEST', label: 'Azure — West Europe (westeurope)', lat: 52.37, lon: 4.90 },
  { id: 'azure-eastasia', provider: 'AZURE', location: 'SG', atlasRegion: 'EAST_ASIA', label: 'Azure — East Asia (eastasia)', lat: 22.32, lon: 114.17 },
  { id: 'azure-southeastasia', provider: 'AZURE', location: 'SG', atlasRegion: 'SOUTHEAST_ASIA', label: 'Azure — Southeast Asia (southeastasia)', lat: 1.35, lon: 103.82 },
  // GCP
  { id: 'gcp-us-central1', provider: 'GCP', location: 'US-VA', atlasRegion: 'CENTRAL_US', label: 'GCP — Iowa (us-central1)', lat: 41.26, lon: -95.86 },
  { id: 'gcp-us-east4', provider: 'GCP', location: 'US-VA', atlasRegion: 'US_EAST_4', label: 'GCP — N. Virginia (us-east4)', lat: 39.04, lon: -77.49 },
  { id: 'gcp-us-west1', provider: 'GCP', location: 'US-OR', atlasRegion: 'WESTERN_US', label: 'GCP — Oregon (us-west1)', lat: 45.60, lon: -121.18 },
  { id: 'gcp-europe-west1', provider: 'GCP', location: 'DE-FF', atlasRegion: 'WESTERN_EUROPE', label: 'GCP — Belgium (europe-west1)', lat: 50.45, lon: 3.82 },
  { id: 'gcp-asia-south1', provider: 'GCP', location: 'IN-MB', atlasRegion: 'ASIA_SOUTH_1', label: 'GCP — Mumbai (asia-south1)', lat: 19.08, lon: 72.88 }
];

const OUTBOUND_IP_DOCS_URL = 'https://www.mongodb.com/docs/atlas/atlas-ui/triggers/functions/security';

const DEDICATED_M_TIERS = [
  'M10', 'M20', 'M30', 'M40', 'M50', 'M60', 'M80', 'M100', 'M140', 'M200', 'M300', 'M400', 'M700'
];

const DEDICATED_R_TIERS = [
  'R40', 'R50', 'R60', 'R80', 'R200', 'R300', 'R400', 'R700'
];

const SEARCH_HIGHCPU_TIERS = [
  'S20_HIGHCPU_NVME', 'S30_HIGHCPU_NVME', 'S40_HIGHCPU_NVME',
  'S50_HIGHCPU_NVME', 'S60_HIGHCPU_NVME', 'S80_HIGHCPU_NVME'
];

const SEARCH_LOWCPU_TIERS = [
  'S30_LOWCPU_NVME', 'S40_LOWCPU_NVME', 'S50_LOWCPU_NVME', 'S60_LOWCPU_NVME',
  'S80_LOWCPU_NVME', 'S90_LOWCPU_NVME', 'S100_LOWCPU_NVME', 'S110_LOWCPU_NVME'
];

const INSTANCE_TIER_ORDER = [
  'M0', 'M2', 'M5', 'FLEX'
].concat(DEDICATED_M_TIERS, DEDICATED_R_TIERS);

function stepInstanceTier(currentTier, delta) {
  if (!currentTier || !delta) return null;
  const upper = String(currentTier).toUpperCase();
  const isNvme = /_NVME$/.test(upper);
  const base = upper.replace(/_NVME$/, '');
  const ladder = DEDICATED_M_TIERS.indexOf(base) !== -1
    ? DEDICATED_M_TIERS
    : (DEDICATED_R_TIERS.indexOf(base) !== -1 ? DEDICATED_R_TIERS : null);
  if (!ladder) return null;
  const idx = ladder.indexOf(base);
  const nextIdx = Math.max(0, Math.min(ladder.length - 1, idx + delta));
  return ladder[nextIdx] + (isNvme ? '_NVME' : '');
}

function stepSearchTier(currentTier, delta) {
  if (!currentTier || !delta) return null;
  const upper = String(currentTier).toUpperCase();
  const ladder = SEARCH_HIGHCPU_TIERS.indexOf(upper) !== -1
    ? SEARCH_HIGHCPU_TIERS
    : (SEARCH_LOWCPU_TIERS.indexOf(upper) !== -1 ? SEARCH_LOWCPU_TIERS : null);
  if (!ladder) return null;
  const idx = ladder.indexOf(upper);
  const nextIdx = Math.max(0, Math.min(ladder.length - 1, idx + delta));
  return ladder[nextIdx];
}

module.exports = {
  DEFAULT_CONFIG,
  APP_SERVICES_REGIONS,
  OUTBOUND_IP_DOCS_URL,
  DEDICATED_M_TIERS,
  DEDICATED_R_TIERS,
  SEARCH_HIGHCPU_TIERS,
  SEARCH_LOWCPU_TIERS,
  INSTANCE_TIER_ORDER,
  stepInstanceTier,
  stepSearchTier
};
