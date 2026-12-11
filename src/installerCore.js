'use strict';

const { APP_SERVICES_REGIONS } = require('./constants');

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = function (deg) { return (deg * Math.PI) / 180; };
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function lookupCatalogRegion(appRegionId) {
  for (let i = 0; i < APP_SERVICES_REGIONS.length; i++) {
    if (APP_SERVICES_REGIONS[i].id === appRegionId) {
      return APP_SERVICES_REGIONS[i];
    }
  }
  return null;
}

function lookupCoordsByAtlasRegion(provider, atlasRegion) {
  const upperProv = String(provider || '').toUpperCase();
  const upperReg = String(atlasRegion || '').toUpperCase();
  for (let i = 0; i < APP_SERVICES_REGIONS.length; i++) {
    const r = APP_SERVICES_REGIONS[i];
    if (r.provider === upperProv && r.atlasRegion === upperReg) {
      return { lat: r.lat, lon: r.lon };
    }
  }
  return null;
}

function intersectAppAndM0Regions(appRegions, provider, m0AtlasRegions) {
  const upperProv = String(provider || '').toUpperCase();
  const m0Set = {};
  for (let i = 0; i < (m0AtlasRegions || []).length; i++) {
    m0Set[String(m0AtlasRegions[i]).toUpperCase()] = true;
  }

  const m0Supported = [];
  const nonM0Supported = [];

  for (let i = 0; i < (appRegions || []).length; i++) {
    const ar = appRegions[i];
    const prov = String(ar.cloud_provider || ar.provider || '').toUpperCase();
    if (prov !== upperProv) continue;
    const cat = lookupCatalogRegion(ar.id);
    if (!cat) continue; // Only offer regions with a verified App Services -> Atlas region mapping
    const entry = {
      id: cat.id,
      provider: cat.provider,
      location: cat.location,
      atlasRegion: cat.atlasRegion,
      label: cat.label
    };
    if (m0Set[cat.atlasRegion]) {
      m0Supported.push(entry);
    } else {
      nonM0Supported.push(entry);
    }
  }

  return { m0Supported: m0Supported, nonM0Supported: nonM0Supported };
}

/**
 * Resolve the SCHEDULER_REGION override against the M0-supported region list.
 * Accepts the App Services id (e.g. "aws-ap-south-1") or the Atlas region name
 * (e.g. "AP_SOUTH_1"), case-insensitive. Throws instead of silently falling back.
 */
function resolveRegionOverride(override, m0Supported) {
  const wanted = String(override || '').trim().toLowerCase();
  if (!wanted) throw new Error('SCHEDULER_REGION is empty.');
  const match = (m0Supported || []).find(
    (r) => r.id.toLowerCase() === wanted || String(r.atlasRegion).toLowerCase() === wanted
  );
  if (!match) {
    const options = (m0Supported || []).map((r) => `${r.id} (${r.atlasRegion})`).join(', ');
    throw new Error(`SCHEDULER_REGION "${override}" is not an M0-supported region for this provider. Options: ${options || 'none'}`);
  }
  return match;
}

function findNearestM0Region(provider, targetAtlasRegion, m0AtlasRegions) {
  const targetCoords = lookupCoordsByAtlasRegion(provider, targetAtlasRegion);
  if (!m0AtlasRegions || m0AtlasRegions.length === 0) {
    return null;
  }
  if (!targetCoords) {
    return { atlasRegion: m0AtlasRegions[0], distanceKm: -1 };
  }
  let best = null;
  for (let i = 0; i < m0AtlasRegions.length; i++) {
    const cand = m0AtlasRegions[i];
    const coords = lookupCoordsByAtlasRegion(provider, cand);
    if (!coords) continue;
    const d = Math.round(haversineKm(targetCoords.lat, targetCoords.lon, coords.lat, coords.lon));
    if (!best || d < best.distanceKm) {
      best = { atlasRegion: cand, distanceKm: d };
    }
  }
  return best || { atlasRegion: m0AtlasRegions[0], distanceKm: -1 };
}

function mergeConfigNonDestructively(existingConfig, defaultConfig) {
  const existing = existingConfig || {};
  const defaults = defaultConfig || {};
  const merged = JSON.parse(JSON.stringify(existing));
  const addedKeys = [];

  function walk(target, def, prefix) {
    const keys = Object.keys(def);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const fullKey = prefix ? prefix + '.' + k : k;
      if (target[k] === undefined) {
        target[k] = JSON.parse(JSON.stringify(def[k]));
        addedKeys.push(fullKey);
      } else if (
        def[k] &&
        typeof def[k] === 'object' &&
        !Array.isArray(def[k]) &&
        target[k] &&
        typeof target[k] === 'object' &&
        !Array.isArray(target[k])
      ) {
        walk(target[k], def[k], fullKey);
      }
    }
  }

  walk(merged, defaults, '');
  return { merged: merged, addedKeys: addedKeys };
}

function computeUpgradePlan(opts) {
  const existingSet = {};
  for (let i = 0; i < (opts.existingFunctions || []).length; i++) {
    existingSet[opts.existingFunctions[i]] = true;
  }
  const functionsToCreate = [];
  const functionsToUpdate = [];
  for (let i = 0; i < (opts.targetFunctions || []).length; i++) {
    const fn = opts.targetFunctions[i];
    if (existingSet[fn]) {
      functionsToUpdate.push(fn);
    } else {
      functionsToCreate.push(fn);
    }
  }
  const configMerge = mergeConfigNonDestructively(opts.existingConfig, opts.defaultConfig);

  return {
    fromVersion: opts.currentVersion || 'unknown',
    toVersion: opts.targetVersion,
    functionsToCreate: functionsToCreate,
    functionsToUpdate: functionsToUpdate,
    addedConfigKeys: configMerge.addedKeys,
    mergedConfig: configMerge.merged,
    touchesSecrets: false,
    touchesStateCluster: false
  };
}

function extractRegionOutboundIps(controlPlaneData, appRegionId) {
  if (!controlPlaneData || !appRegionId) {
    return { matchedRegion: null, ips: [] };
  }
  const dashIdx = appRegionId.indexOf('-');
  if (dashIdx === -1) return { matchedRegion: null, ips: [] };
  const providerKey = appRegionId.slice(0, dashIdx).toLowerCase();
  const regionSlug = appRegionId.slice(dashIdx + 1).toLowerCase();

  // Strict: only the selected region's IPs. Never fall back to other regions of the same
  // provider; an over-broad access list is worse than a loud failure.
  const outMap = (controlPlaneData.outbound && controlPlaneData.outbound[providerKey]) || {};
  if (Array.isArray(outMap[regionSlug]) && outMap[regionSlug].length > 0) {
    return { matchedRegion: regionSlug, ips: outMap[regionSlug].slice() };
  }
  return { matchedRegion: null, ips: [] };
}

function buildBulkAccessListEntries(ips) {
  return (ips || []).map(function (ip) {
    return ip.indexOf('/') !== -1 ? { cidrBlock: ip } : { ipAddress: ip };
  });
}

module.exports = {
  intersectAppAndM0Regions,
  findNearestM0Region,
  resolveRegionOverride,
  mergeConfigNonDestructively,
  computeUpgradePlan,
  extractRegionOutboundIps,
  buildBulkAccessListEntries
};
