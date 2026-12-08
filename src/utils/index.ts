export {
  clampNormalTilt,
  composeAlignedYaw,
  violatesMinSpacing,
  evaluatePlacementBand,
  evaluateProximityMasks,
} from './placementLimits';
export type { ScatterPoint2 } from './placementLimits';
export {
  extractAlphaContours,
  buildOpacityCutoutGeometry,
  cutMeshByOpacityMask,
  bleedTransparentEdgeColors,
} from './opacityCutout';
export type {
  AlphaMaskImageData,
  UVPoint,
  OpacityCutoutProjection,
  OpacityCutoutOptions,
  OpacityCutoutResult,
  CutMeshByOpacityOptions,
} from './opacityCutout';
export { SeededRandom } from './SeededRandom';
export { PerlinNoise } from './PerlinNoise';
export { InstancePool } from './InstancePool';
export { ScatterSerializer } from './ScatterSerializer';
export type { ScatterSaveData, SerializedScatterConfig, SerializedInstance } from './ScatterSerializer';
