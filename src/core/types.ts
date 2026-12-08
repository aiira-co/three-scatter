import * as THREE from 'three';

/**
 * Noise distribution configuration for procedural placement variation
 */
export interface NoiseDistributionConfig {
  enabled: boolean;
  scale?: number;
  octaves?: number;
  persistence?: number;
  lacunarity?: number;
  threshold?: number;
  power?: number;
  offset?: number;
  scaleVariation?: number;
}

/**
 * Event callbacks for scatter system lifecycle
 */
export interface ScatterEvents {
  /** Called when a chunk is activated with instances */
  onChunkActivated?: (chunkKey: string, instanceCount: number) => void;
  /** Called when a chunk is deactivated */
  onChunkDeactivated?: (chunkKey: string) => void;
  /** Called when scatter statistics change */
  onStatsChanged?: (stats: ScatterStats) => void;
}

/**
 * Scatter system statistics
 */
export interface ScatterStats {
  instances: { active: number; total: number; max: number };
  chunks: { total: number; active: number };
  meshes: number;
}

/**
 * Single LOD level configuration
 */
export interface LODLevel {
  /** Distance threshold for this LOD level */
  distance: number;
  /** Density multiplier (0-1) */
  densityMultiplier: number;
  /** Optional scale multiplier */
  scaleMultiplier?: number;
}

/**
 * LOD configuration for progressive detail reduction
 */
export interface LODConfig {
  /** Array of LOD levels, ordered by distance (ascending) */
  levels: LODLevel[];
  /** Blend distance between levels (optional smooth transition) */
  blendDistance?: number;
}

/**
 * Keep chunks resident beyond the view frustum / visibility range so turning
 * the camera does not re-run placement. Hidden instances stay allocated and
 * are zero-scaled until they leave the unload radius.
 */
export interface ChunkRetentionConfig {
  enabled: boolean;
  /**
   * Extra residency as a fraction of {@link BaseScatterConfig.visibilityRange}.
   * Unload radius is `visibilityRange * (1 + unloadMargin)`. Default: 0.25.
   */
  unloadMargin?: number;
  /**
   * Owner veto queried while scatter updates visibility. Prevents distance or
   * frustum tests from re-showing a chunk occlusion / zones have hidden.
   */
  isExternallyHidden?: (chunkKey: string) => boolean;
}

/**
 * Density map configuration for texture-based density modulation
 */
export interface DensityMapConfig {
  /** URL to density map texture (optional if you only use {@link BaseScatterSystem.setDensityMapImageData}) */
  textureUrl?: string;
  /** Which channel to sample (default: 'r') */
  channel?: 'r' | 'g' | 'b' | 'a';
  /** World bounds the texture maps to */
  worldBounds: THREE.Box2;
  /** Multiplier applied to sampled value */
  multiplier?: number;
}

/**
 * Soft-edged min/max acceptance window.
 */
export interface PlacementBandConfig {
  min: number;
  max: number;
  /** Transition width on each side in the same units as min/max (0 = hard cut). */
  feather?: number;
}

/**
 * Spatial proximity mask around points, polylines, or bounding boxes.
 */
export interface ProximityMaskConfig {
  /** 'exclude' clears instances inside radius; 'include' keeps instances only inside radius. */
  mode: 'exclude' | 'include';
  points?: THREE.Vector3[];
  polyline?: THREE.Vector3[];
  bounds?: THREE.Box3[];
  radius: number;
  falloff?: number;
}

export interface SurfaceSampleResult {
  y: number;
  normal?: THREE.Vector3;
}

export type SurfaceSampler = (x: number, z: number) => SurfaceSampleResult | null;

/**
 * Base configuration shared by all scatter systems
 */
export interface BaseScatterConfig {
  /** Source mesh or group to instance */
  source: THREE.Mesh | THREE.Group;
  /** Instances per unit area (or volume for VolumeScatter) */
  density: number;
  /** Maximum number of instances to create */
  maxInstances?: number;
  /** Distance from camera where instances are visible */
  visibilityRange: number;
  /** Size of each chunk for spatial partitioning */
  chunkSize?: number;
  /** Min/max scale range for instances */
  scaleRange?: [number, number];
  /** Min/max Y rotation range in radians */
  rotationRange?: [number, number];
  /** Vertical offset applied to all instances */
  heightOffset?: number;
  /** Align instances to surface normal */
  alignToNormal?: boolean;
  /** Minimum metres between instances. 0 turns the check off. */
  minSpacing?: number;
  /**
   * Maximum lean from world up, in degrees, after normal alignment.
   * 90 keeps the full slope. 0 stands instances upright.
   */
  tiltLimit?: number;
  /** Seed for deterministic random placement */
  randomSeed?: number;
  /** Show debug wireframes for chunks */
  showChunksDebug?: boolean;
  /** Noise-based distribution settings */
  noiseDistribution?: NoiseDistributionConfig;
  /** Event callbacks */
  events?: ScatterEvents;
  /** LOD configuration for distance-based density */
  lod?: LODConfig;
  /** Density map for texture-based density variation */
  densityMap?: DensityMapConfig;
  /**
   * Keep chunks resident by distance instead of destroying them when they
   * leave the view frustum. Off by default.
   */
  chunkRetention?: ChunkRetentionConfig;
  /** Optional height window (world Y / terrain height) with feathered edges. */
  heightRange?: PlacementBandConfig;
  /** Optional slope window (degrees from world up) with feathered edges. */
  slopeRange?: PlacementBandConfig;
  /** Optional proximity exclusion/inclusion masks around scene points, paths, or bounds. */
  proximityMasks?: ProximityMaskConfig[];
  /** Scale falloff near mask/band/proximity borders (0 = uniform, 1 = strong shrink at low weight). */
  scaleByDensity?: number;
  /** Scale falloff on steeper slopes (0 = uniform, 1 = shrink up to 85% at 90 degrees). */
  scaleBySlope?: number;
}

/**
 * Required version of BaseScatterConfig with all optional fields filled
 */
export type RequiredScatterConfig = Required<Omit<BaseScatterConfig, 'events' | 'chunkRetention' | 'heightRange' | 'slopeRange' | 'proximityMasks'>> & {
  noiseDistribution: Required<NoiseDistributionConfig>;
  events: ScatterEvents;
  chunkRetention?: ChunkRetentionConfig;
  heightRange?: PlacementBandConfig;
  slopeRange?: PlacementBandConfig;
  proximityMasks?: ProximityMaskConfig[];
};

