import * as THREE from 'three';

export interface LocationData {
  lat: number;
  lon: number;
  displayName: string;
}

export interface ParsedWay {
  id: number;
  tags: Record<string, string>;
  points: { x: number; y: number }[];
}

export interface CityData {
  buildings: ParsedWay[];
  roads: ParsedWay[];
  parks: ParsedWay[];
  water: ParsedWay[];
  landuse: ParsedWay[];
  amenities: ParsedWay[];
}

interface CacheEntry {
  data: CityData;
  timestamp: number;
  lat: number;
  lon: number;
}

const CACHE_PREFIX = 'osm-cache-';
const CACHE_DURATION = 24 * 60 * 60 * 1000; // 24 hours

function getCacheKey(lat: number, lon: number): string {
  const roundedLat = Math.round(lat * 1000) / 1000;
  const roundedLon = Math.round(lon * 1000) / 1000;
  return `${CACHE_PREFIX}${roundedLat},${roundedLon}`;
}

function getCachedData(lat: number, lon: number): CityData | null {
  try {
    const key = getCacheKey(lat, lon);
    const cached = localStorage.getItem(key);
    if (!cached) return null;
    const entry: CacheEntry = JSON.parse(cached);
    const age = Date.now() - entry.timestamp;
    if (age < CACHE_DURATION) {
      console.log('[OSM Cache] Using cached data');
      return entry.data;
    }
    localStorage.removeItem(key);
    return null;
  } catch (e) {
    return null;
  }
}

function setCachedData(lat: number, lon: number, data: CityData): void {
  try {
    const key = getCacheKey(lat, lon);
    const entry: CacheEntry = { data, timestamp: Date.now(), lat, lon };
    localStorage.setItem(key, JSON.stringify(entry));
  } catch (e) {
    // localStorage full or unavailable
  }
}

export async function geocode(address: string): Promise<LocationData> {
  const res = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(address)}&format=json&limit=1`);
  if (!res.ok) throw new Error('Geocoding failed');
  const data = await res.json();
  
  if (data && data.length > 0) {
    return {
      lat: parseFloat(data[0].lat),
      lon: parseFloat(data[0].lon),
      displayName: data[0].display_name
    };
  }
  throw new Error('Location not found');
}

export async function fetchOSM(lat: number, lon: number): Promise<CityData> {
  // Check cache first
  const cached = getCachedData(lat, lon);
  if (cached) return cached;

  const radius = 0.006; // roughly 600m radius
  const s = lat - radius;
  const w = lon - radius;
  const n = lat + radius;
  const e = lon + radius;
  const bbox = `${s},${w},${n},${e}`;

  const query = `
    [out:json][timeout:25];
    (
      way["building"](${bbox});
      way["amenity"](${bbox});
      way["highway"~"^(motorway|trunk|primary|secondary|tertiary|residential|pedestrian|living_street|footway|path|cycleway)$"](${bbox});
      way["leisure"~"^(park|garden|pitch)$"](${bbox});
      way["natural"~"^(water|wood|scrub|beach|sand|bare_rock|cliff|coastline|hill|ridge)$"](${bbox});
      way["waterway"](${bbox});
      way["landuse"~"^(grass|forest|recreation_ground|commercial|industrial|residential)$"](${bbox});
    );
    out body;
    >;
    out skel qt;
  `;

  const endpoints = [
    'https://osm.hpi.de/overpass/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass-api.de/api/interpreter'
  ];

  let lastError: Error | null = null;

  for (const endpoint of endpoints) {
    try {
      console.log(`[OSM] Trying ${endpoint}...`);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${endpoint}`);
      }

      const data = await res.json();
      const result = parseOSM(data, lat, lon);
      setCachedData(lat, lon, result);
      console.log(`[OSM] Data fetched from ${endpoint}`);
      return result;
    } catch (error) {
      console.warn(`[OSM] ${endpoint} failed:`, error);
      lastError = error as Error;
    }
  }

  // All endpoints failed, try seed data from GitHub or local
  console.warn('[OSM] All API endpoints failed, using seed data');
  const seedUrls = [
    'https://raw.githubusercontent.com/USERNAME/REPO/main/src/lib/osm-seed.json', // GitHub hosted
    '/src/lib/osm-seed.json' // local fallback
  ];

  for (const url of seedUrls) {
    try {
      const seedResponse = await fetch(url);
      if (seedResponse.ok) {
        const seedData: CityData = await seedResponse.json();
        console.log(`[OSM] Using seed data from ${url}`);
        setCachedData(lat, lon, seedData);
        return seedData;
      }
    } catch (seedError) {
      console.warn(`[OSM] Seed data fetch failed for ${url}:`, seedError);
    }
  }

  throw lastError || new Error('Failed to fetch OSM data. Check connection.');
}

function parseOSM(data: any, centerLat: number, centerLon: number): CityData {
  const result: CityData = {
    buildings: [],
    roads: [],
    parks: [],
    water: [],
    landuse: [],
    amenities: []
  };

  if (!data || !data.elements) return result;

  const nodeMap = new Map<number, { x: number; y: number }>();
  const ways: any[] = [];

  // Approximate scales to convert lat/lon to meters locally
  const scaleZ = 111320; 
  const scaleX = 40075000 * Math.cos(centerLat * Math.PI / 180) / 360; 

  for (const el of data.elements) {
    if (el.type === 'node') {
      nodeMap.set(el.id, {
        x: (el.lon - centerLon) * scaleX,
        y: -(el.lat - centerLat) * scaleZ 
      });
    } else if (el.type === 'way') {
      ways.push(el);
    }
  }

  for (const way of ways) {
    if (!way.nodes) continue;
    
    // Create local coordinate points
    const points = way.nodes
      .map((id: number) => nodeMap.get(id))
      .filter((p: any) => p !== undefined);

    if (points.length < 2) continue;

    const parsedWay: ParsedWay = {
      id: way.id,
      tags: way.tags || {},
      points
    };

    if (parsedWay.tags.building) {
      result.buildings.push(parsedWay);
    } else if (parsedWay.tags.highway) {
      result.roads.push(parsedWay);
    } else if (parsedWay.tags.natural === 'water' || parsedWay.tags.waterway || parsedWay.tags.natural === 'coastline') {
      const isRiver = parsedWay.tags.waterway === 'river' || parsedWay.tags.waterway === 'stream' || parsedWay.tags.water === 'river' || parsedWay.tags.waterway === 'canal' || parsedWay.tags.waterway === 'riverbank';
      if (!isRiver) {
        result.water.push(parsedWay);
      }
    } else if (
      parsedWay.tags.leisure || 
      parsedWay.tags.natural === 'wood' || 
      parsedWay.tags.natural === 'scrub' ||
      parsedWay.tags.natural === 'beach' ||
      parsedWay.tags.natural === 'sand' ||
      parsedWay.tags.natural === 'bare_rock' ||
      parsedWay.tags.natural === 'cliff' ||
      parsedWay.tags.natural === 'hill' ||
      parsedWay.tags.natural === 'ridge' ||
      parsedWay.tags.landuse === 'grass' ||
      parsedWay.tags.landuse === 'forest' ||
      parsedWay.tags.landuse === 'recreation_ground'
    ) {
      result.parks.push(parsedWay);
    } else if (parsedWay.tags.amenity) {
      result.amenities.push(parsedWay);
    } else if (parsedWay.tags.landuse) {
      result.landuse.push(parsedWay);
    }
  }

  return result;
}
