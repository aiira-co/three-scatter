// Core
export { BaseScatterSystem } from './core';
export type {
  BaseScatterConfig,
  RequiredScatterConfig,
  NoiseDistributionConfig,
  ChunkData,
  ScatterEvents,
  ScatterStats,
  LODLevel,
  LODConfig,
  DensityMapConfig,
  ChunkRetentionConfig,
  PlacementBandConfig,
  ProximityMaskConfig,
  SurfaceSampleResult,
  SurfaceSampler,
} from './core';

// Systems
export {
  HeightmapScatterSystem,
  MeshScatterSystem,
  CurveScatterSystem,
  VolumeScatterSystem,
  RadialScatterSystem,
  GridScatterSystem,
  SplineScatterSystem,
  PhysicsScatterSystem
} from './systems';

export type {
  HeightmapScatterConfig,
  HeightmapScatterPlacement,
  MeshScatterConfig,
  CurveScatterConfig,
  VolumeScatterConfig,
  RadialScatterConfig,
  GridScatterConfig,
  SplineScatterConfig,
  PhysicsScatterConfig,
  PhysicsBody
} from './systems';

// Utils
export {
  SeededRandom,
  PerlinNoise,
  InstancePool,
  ScatterSerializer,
  clampNormalTilt,
  composeAlignedYaw,
  violatesMinSpacing,
  evaluatePlacementBand,
  evaluateProximityMasks,
  extractAlphaContours,
  buildOpacityCutoutGeometry,
  cutMeshByOpacityMask,
  bleedTransparentEdgeColors,
} from './utils';

export type {
  ScatterSaveData,
  SerializedScatterConfig,
  SerializedInstance,
  AlphaMaskImageData,
  UVPoint,
  OpacityCutoutProjection,
  OpacityCutoutOptions,
  OpacityCutoutResult,
  CutMeshByOpacityOptions,
} from './utils';

// Features
export {
  ScatterBlender,
  ScatterBrush
} from './features';

export type {
  ScatterLayer,
  BlenderConfig,
  BrushConfig,
  PaintedInstance
} from './features';

// Converter
export { MeshToInstancedMeshConverter } from './converter';
export type { ITransformationData } from './converter';
