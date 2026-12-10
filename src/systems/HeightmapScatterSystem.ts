import * as THREE from 'three';
import { BaseScatterSystem, BaseScatterConfig, ChunkData } from '../core';
import { PerlinNoise, SeededRandom, violatesMinSpacing } from '../utils';

/**
 * Configuration for heightmap-based scatter
 */
export interface HeightmapScatterConfig extends BaseScatterConfig {
  /** World size in units */
  worldSize: number;
  /** World size on Z axis (defaults to worldSize for square worlds) */
  worldSizeZ?: number;
  /** World origin (min X, min Z). Defaults to centered world: (-worldSize/2, -worldSize/2) */
  worldOrigin?: THREE.Vector2;
  /** URL to height map image */
  heightMapUrl?: string;
  /** Direct height map data (RGBA) */
  heightMapData?: Uint8Array | Uint8ClampedArray;
  /** Unquantized row-major height samples in meters (row 0 = +Z, relative to heightOffset) */
  heightMapFloats?: Float32Array;
  /** Height map dimensions when using direct data */
  heightMapSize?: [number, number];
  /** Height multiplier */
  heightMapScale?: number;
  /** URL to mask image (white = place, black = no place) */
  maskMapUrl?: string;
  /** Direct mask map data (RGBA) */
  maskMapData?: Uint8Array | Uint8ClampedArray;
  /** Mask map dimensions when using direct data */
  maskMapSize?: [number, number];
  /** Maximum slope in degrees for placement */
  slopeLimit?: number;
  /**
   * When the scatter group is parented under transformed objects, instance matrices are expressed in
   * local space while placement uses world XZ + sampled height. Premultiply each composed instance
   * matrix by this inverse (typically `parent.matrixWorld.clone().invert()`) so instances align with
   * the sampled world surface.
   */
  scatterSpaceInverse?: THREE.Matrix4;
}

/** One instance as {@link HeightmapScatterSystem.collectPlacements} reports it, in world space. */
export interface HeightmapScatterPlacement {
  chunkKey: string;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  scale: THREE.Vector3;
}

/**
 * Scatter system using heightmap textures for terrain-based distribution
 */
export class HeightmapScatterSystem extends BaseScatterSystem {
  private heightMap: THREE.Texture | null = null;
  private heightMapData: Uint8Array | Uint8ClampedArray | null = null;
  private heightMapFloats: Float32Array | null = null;
  private heightMapWidth = 0;
  private heightMapHeight = 0;
  private maskMap: THREE.Texture | null = null;
  private maskMapData: Uint8Array | Uint8ClampedArray | null = null;
  private maskMapWidth = 0;
  private maskMapHeight = 0;
  private worldSizeX: number;
  private worldSizeZ: number;
  private worldOrigin: THREE.Vector2;
  private heightMapScale: number;
  private slopeLimit: number;
  private scatterSpaceInverse: THREE.Matrix4 | null = null;
  /** Points for this update, including chunks that are not resident. Load order must not change them. */
  private _placementMemo = new Map<string, { x: number; z: number }[]>();
  /** Set while {@link collectPlacements} runs: candidates ignore the camera's density LOD. */
  private _collectingFullDensity = false;

  constructor(config: HeightmapScatterConfig) {
    super(config);
    this.worldSizeX = config.worldSize;
    this.worldSizeZ = config.worldSizeZ ?? config.worldSize;
    this.worldOrigin = config.worldOrigin
      ? config.worldOrigin.clone()
      : new THREE.Vector2(-this.worldSizeX / 2, -this.worldSizeZ / 2);
    this.heightMapScale = config.heightMapScale ?? 0.2;
    this.slopeLimit = config.slopeLimit ?? 45;
    this.scatterSpaceInverse = config.scatterSpaceInverse?.clone() ?? null;
    this.init();
  }

  protected async initializeDistribution(): Promise<void> {
    const loader = new THREE.TextureLoader();
    const cfgTyped = this.config as unknown as HeightmapScatterConfig;

    if (cfgTyped.heightMapFloats) {
      this.heightMapFloats = cfgTyped.heightMapFloats;
    }

    if (cfgTyped.heightMapData) {
      this.heightMapData = cfgTyped.heightMapData;
      const dims = this.resolveDataDimensions(cfgTyped.heightMapData, cfgTyped.heightMapSize);
      this.heightMapWidth = dims.width;
      this.heightMapHeight = dims.height;
    } else if (cfgTyped.heightMapFloats) {
      const dims = this.resolveFloatDimensions(cfgTyped.heightMapFloats, cfgTyped.heightMapSize);
      this.heightMapWidth = dims.width;
      this.heightMapHeight = dims.height;
    } else if (cfgTyped.heightMapUrl) {
      this.heightMap = await loader.loadAsync(cfgTyped.heightMapUrl);
      this.heightMapData = await this.extractTextureData(this.heightMap);
      const img = this.heightMap.image as HTMLImageElement;
      this.heightMapWidth = img.width;
      this.heightMapHeight = img.height;
    }

    if (cfgTyped.maskMapData) {
      this.maskMapData = cfgTyped.maskMapData;
      const dims = this.resolveDataDimensions(cfgTyped.maskMapData, cfgTyped.maskMapSize);
      this.maskMapWidth = dims.width;
      this.maskMapHeight = dims.height;
    } else if (cfgTyped.maskMapUrl) {
      this.maskMap = await loader.loadAsync(cfgTyped.maskMapUrl);
      this.maskMapData = await this.extractTextureData(this.maskMap);
      const img = this.maskMap.image as HTMLImageElement;
      this.maskMapWidth = img.width;
      this.maskMapHeight = img.height;
    }
  }

  protected updateChunks(): void {
    const camera = this.getCurrentCamera();
    if (!camera) return;
    this._placementMemo = new Map();
    const cameraPos = camera.position;
    const chunkSize = this.config.chunkSize;
    const residentRange = this.getResidentRange();
    const retain = this.isRetentionEnabled();
    const minWorldX = this.worldOrigin.x;
    const minWorldZ = this.worldOrigin.y;
    const maxWorldX = minWorldX + this.worldSizeX;
    const maxWorldZ = minWorldZ + this.worldSizeZ;

    const residents: Array<{
      key: string;
      x: number;
      z: number;
      bounds: THREE.Box3;
      scatterVisible: boolean;
    }> = [];
    const residentKeys = new Set<string>();

    const startX = Math.floor((cameraPos.x - residentRange) / chunkSize) * chunkSize;
    const endX = Math.ceil((cameraPos.x + residentRange) / chunkSize) * chunkSize;
    const startZ = Math.floor((cameraPos.z - residentRange) / chunkSize) * chunkSize;
    const endZ = Math.ceil((cameraPos.z + residentRange) / chunkSize) * chunkSize;

    for (let x = startX; x <= endX; x += chunkSize) {
      for (let z = startZ; z <= endZ; z += chunkSize) {
        const chunkX = x + chunkSize / 2;
        const chunkZ = z + chunkSize / 2;

        if (chunkX < minWorldX || chunkX > maxWorldX || chunkZ < minWorldZ || chunkZ > maxWorldZ) continue;

        const dx = chunkX - cameraPos.x;
        const dz = chunkZ - cameraPos.z;
        const distance = Math.sqrt(dx * dx + dz * dz);
        if (distance > residentRange) continue;

        const chunkBounds = new THREE.Box3(
          new THREE.Vector3(chunkX - chunkSize / 2, -1000, chunkZ - chunkSize / 2),
          new THREE.Vector3(chunkX + chunkSize / 2, 1000, chunkZ + chunkSize / 2)
        );
        const scatterVisible = this.isChunkScatterVisible(chunkX, chunkZ, chunkBounds);
        // Without retention, frustum still gates residency so turning away
        // releases instances. With retention, off-frustum chunks stay allocated.
        if (!retain && !scatterVisible) continue;

        const key = this.getChunkKey(chunkX, chunkZ);
        residentKeys.add(key);
        residents.push({ key, x: chunkX, z: chunkZ, bounds: chunkBounds, scatterVisible });
      }
    }

    // Release everything leaving before populating, so peak allocation is the
    // resident set rather than outgoing + incoming.
    for (const [key, chunk] of this.chunks.entries()) {
      if (!residentKeys.has(key) && chunk.isActive) {
        this.deactivateChunk(key);
      }
    }

    const releaseGeneration = this.instancePool.getReleaseGeneration();
    for (const resident of residents) {
      const chunk = this.chunks.get(resident.key);
      const needsPopulate = !chunk?.isActive;
      const needsLodRefresh = !!chunk?.isActive && this.chunkNeedsLODRefresh(chunk, resident.x, resident.z);
      const needsStarvedRetry = !!chunk?.isActive
        && chunk.starvedGeneration !== undefined
        && releaseGeneration > chunk.starvedGeneration;

      if (needsPopulate) {
        this.activateChunk(resident.x, resident.z);
      } else if (needsLodRefresh || needsStarvedRetry) {
        this.rebuildChunk(resident.x, resident.z);
      }
    }

    for (const resident of residents) {
      this.syncChunkScatterVisibility(resident.key, resident.scatterVisible);
    }
  }

  protected populateChunk(chunk: ChunkData, centerX: number, centerZ: number): void {
    const lodMultiplier = this.getLODDensityMultiplier(centerX, centerZ);
    chunk.populatedLodMultiplier = lodMultiplier;
    const candidates = this._acceptedPoints(centerX, centerZ);
    // LOD only removes a stable suffix; it never changes spacing decisions.
    const local = this.config.minSpacing > 0
      ? candidates.slice(0, Math.floor(candidates.length * Math.min(1, Math.max(0, lodMultiplier))))
      : candidates;
    chunk.placedPoints = local.slice();

    const chunkSeed = this._chunkSeed(centerX, centerZ);
    const transformRng = new SeededRandom((chunkSeed ^ 0x85ebca6b) >>> 0);
    const needsWeightForScale = this.config.scaleByDensity > 0;
    const needsSlope = this.config.alignToNormal || this.config.scaleBySlope > 0 || needsWeightForScale;

    for (const point of local) {
      const height = this.sampleHeight(point.x, point.z);
      if (height === null) continue;

      const instanceId = this.instancePool.acquire();
      if (instanceId === null) {
        chunk.starvedGeneration = this.instancePool.getReleaseGeneration();
        break;
      }

      const normal = needsSlope ? this.sampleNormal(point.x, point.z) : new THREE.Vector3(0, 1, 0);
      const slope = (this.config.scaleBySlope > 0 || needsWeightForScale) ? this.calculateSlope(normal) : 0;
      const placementWeight = needsWeightForScale && chunk.noiseGenerator
        ? this.evaluatePlacementWeight(point.x, height, point.z, slope, chunk.noiseGenerator)
        : 1;
      const position = new THREE.Vector3(point.x, height, point.z);
      const transform = this.createInstanceTransform(
        position,
        transformRng,
        normal,
        chunk.noiseGenerator ?? undefined,
        placementWeight,
        slope,
      );

      if (this.scatterSpaceInverse) {
        const m = new THREE.Matrix4().compose(
          transform.position,
          new THREE.Quaternion().setFromEuler(transform.rotation),
          transform.scale
        );
        m.premultiply(this.scatterSpaceInverse);
        const q = new THREE.Quaternion();
        m.decompose(transform.position, q, transform.scale);
        transform.rotation.setFromQuaternion(q);
      }

      this.converter.setInstanceTransform(instanceId, transform.position, transform.rotation, transform.scale);
      chunk.instances.push(instanceId);
    }
  }

  /**
   * Every instance this system places inside `bounds` (world XZ), whether or not its chunk is
   * resident. Same points, heights, rotations and scales as streaming produces, from the same code,
   * so a caller can plan around instances the camera has not reached yet: grass clearings, navmesh
   * obstacles. Two things streaming does are left out: the camera's density LOD (this is the full
   * set) and the instance pool's cap. Transforms are in world space, before `scatterSpaceInverse`.
   */
  collectPlacements(bounds?: { minX: number; maxX: number; minZ: number; maxZ: number }): HeightmapScatterPlacement[] {
    const chunkSize = this.config.chunkSize;
    const placements: HeightmapScatterPlacement[] = [];
    if (!(chunkSize > 0) || !(this.config.density > 0)) {
      return placements;
    }
    const worldMinX = this.worldOrigin.x;
    const worldMinZ = this.worldOrigin.y;
    const worldMaxX = worldMinX + this.worldSizeX;
    const worldMaxZ = worldMinZ + this.worldSizeZ;
    const minX = Math.max(worldMinX, bounds?.minX ?? worldMinX);
    const maxX = Math.min(worldMaxX, bounds?.maxX ?? worldMaxX);
    const minZ = Math.max(worldMinZ, bounds?.minZ ?? worldMinZ);
    const maxZ = Math.min(worldMaxZ, bounds?.maxZ ?? worldMaxZ);
    if (maxX < minX || maxZ < minZ) {
      return placements;
    }

    // Streaming's memo may hold LOD-thinned candidates; keep this pass's points apart from it.
    const streamingMemo = this._placementMemo;
    this._placementMemo = new Map();
    this._collectingFullDensity = true;
    try {
      // The same chunk grid as updateChunks: cells on multiples of chunkSize, centred half a cell in.
      const startX = Math.floor(minX / chunkSize) * chunkSize;
      const endX = Math.ceil(maxX / chunkSize) * chunkSize;
      const startZ = Math.floor(minZ / chunkSize) * chunkSize;
      const endZ = Math.ceil(maxZ / chunkSize) * chunkSize;
      for (let x = startX; x <= endX; x += chunkSize) {
        for (let z = startZ; z <= endZ; z += chunkSize) {
          const centerX = x + chunkSize / 2;
          const centerZ = z + chunkSize / 2;
          if (centerX < worldMinX || centerX > worldMaxX || centerZ < worldMinZ || centerZ > worldMaxZ) continue;
          this._collectChunkPlacements(centerX, centerZ, minX, maxX, minZ, maxZ, placements);
        }
      }
    } finally {
      this._collectingFullDensity = false;
      this._placementMemo = streamingMemo;
    }
    return placements;
  }

  /**
   * World height and normal of the surface instances stand on, or null outside the heightmap. The
   * height includes `heightOffset`, as instance positions do.
   */
  sampleSurface(x: number, z: number, normalTarget = new THREE.Vector3()): { y: number; normal: THREE.Vector3 } | null {
    const height = this.sampleHeight(x, z);
    if (height === null) return null;
    normalTarget.copy(this.sampleNormal(x, z));
    return { y: height + this.config.heightOffset, normal: normalTarget };
  }

  /** populateChunk without the pool: the transforms it would write, in the same order. */
  private _collectChunkPlacements(
    centerX: number,
    centerZ: number,
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    out: HeightmapScatterPlacement[],
  ): void {
    const local = this._acceptedPoints(centerX, centerZ);
    if (local.length === 0) return;
    const chunkSeed = this._chunkSeed(centerX, centerZ);
    const noise = new PerlinNoise(chunkSeed);
    const transformRng = new SeededRandom((chunkSeed ^ 0x85ebca6b) >>> 0);
    const needsWeightForScale = this.config.scaleByDensity > 0;
    const needsSlope = this.config.alignToNormal || this.config.scaleBySlope > 0 || needsWeightForScale;
    const chunkKey = this.getChunkKey(centerX, centerZ);

    for (const point of local) {
      const height = this.sampleHeight(point.x, point.z);
      if (height === null) continue;
      const normal = needsSlope ? this.sampleNormal(point.x, point.z) : new THREE.Vector3(0, 1, 0);
      const slope = (this.config.scaleBySlope > 0 || needsWeightForScale) ? this.calculateSlope(normal) : 0;
      const placementWeight = needsWeightForScale
        ? this.evaluatePlacementWeight(point.x, height, point.z, slope, noise)
        : 1;
      // Always draw the transform, in or out of bounds, so the random stream stays aligned with
      // populateChunk's.
      const transform = this.createInstanceTransform(
        new THREE.Vector3(point.x, height, point.z),
        transformRng,
        normal,
        noise,
        placementWeight,
        slope,
      );
      if (point.x < minX || point.x > maxX || point.z < minZ || point.z > maxZ) continue;
      out.push({
        chunkKey,
        position: transform.position,
        quaternion: new THREE.Quaternion().setFromEuler(transform.rotation),
        scale: transform.scale,
      });
    }
  }

  /**
   * Yield to full-density local candidates from earlier neighboring chunks.
   * Neighbors do not resolve their own neighbors here: even a candidate which
   * later loses a border conflict reserves its space. This conservative border
   * thinning gives a finite halo and a camera-independent, globally spaced set.
   */
  private _acceptedPoints(centerX: number, centerZ: number): { x: number; z: number }[] {
    const local = this._localCandidates(centerX, centerZ);
    if (this.config.minSpacing <= 0) return local;
    const half = this.config.chunkSize / 2;
    const bounds = new THREE.Box3(
      new THREE.Vector3(centerX - half, -1000, centerZ - half),
      new THREE.Vector3(centerX + half, 1000, centerZ + half),
    );
    const anchors = this._deterministicAnchors(centerX, centerZ, bounds);
    return local.filter((point) => !violatesMinSpacing(point.x, point.z, anchors, this.config.minSpacing));
  }

  private _localCandidates(centerX: number, centerZ: number): { x: number; z: number }[] {
    const key = `${centerX}:${centerZ}`;
    const cached = this._placementMemo.get(key);
    if (cached) {
      return cached;
    }

    const local: { x: number; z: number }[] = [];
    this._placementMemo.set(key, local);
    const chunkSize = this.config.chunkSize;
    if (!(chunkSize > 0) || !this._chunkCenterInWorld(centerX, centerZ)) {
      return local;
    }

    const halfSize = chunkSize / 2;
    const minX = centerX - halfSize;
    const maxX = centerX + halfSize;
    const minZ = centerZ - halfSize;
    const maxZ = centerZ + halfSize;
    const accepted: { x: number; z: number }[] = [];

    const lodMultiplier = this.config.minSpacing > 0 || this._collectingFullDensity
      ? 1
      : this.getLODDensityMultiplier(centerX, centerZ);
    const targetCount = Math.floor(chunkSize * chunkSize * this.config.density * lodMultiplier);
    const maxAttempts = targetCount * 3;
    const minSpacing = this.config.minSpacing;
    const chunkSeed = this._chunkSeed(centerX, centerZ);
    const rng = new SeededRandom(chunkSeed);
    const noise = new PerlinNoise(chunkSeed);
    let placed = 0;
    let attempts = 0;

    const needsSlopeCheck = this.slopeLimit < 90 || !!this.config.slopeRange;
    const needsAdvancedWeight = !!(this.config.heightRange || this.config.slopeRange || this.config.proximityMasks?.length);

    while (placed < targetCount && attempts < maxAttempts) {
      attempts++;
      const x = rng.range(minX, maxX);
      const z = rng.range(minZ, maxZ);
      if (violatesMinSpacing(x, z, accepted, minSpacing)) continue;
      if (!needsAdvancedWeight && !this.shouldPlaceInstance(x, z, noise, rng)) continue;
      if (!this.checkMask(x, z)) continue;
      const height = this.sampleHeight(x, z);
      if (height === null) continue;
      const slope = needsSlopeCheck ? this.calculateSlope(this.sampleNormal(x, z)) : 0;
      if (slope > this.slopeLimit) continue;
      if (needsAdvancedWeight) {
        const weight = this.evaluatePlacementWeight(x, height, z, slope, noise);
        if (!this.passesPlacementWeight(weight, x, z, rng)) continue;
      }

      const point = { x, z };
      accepted.push(point);
      local.push(point);
      placed++;
    }

    return local;
  }

  private _deterministicAnchors(
    centerX: number,
    centerZ: number,
    bounds: THREE.Box3,
  ): { x: number; z: number }[] {
    const minSpacing = this.config.minSpacing;
    const chunkSize = this.config.chunkSize;
    if (minSpacing <= 0 || !(chunkSize > 0)) {
      return [];
    }

    const reach = Math.max(1, Math.ceil(minSpacing / chunkSize));
    const minX = bounds.min.x - minSpacing;
    const maxX = bounds.max.x + minSpacing;
    const minZ = bounds.min.z - minSpacing;
    const maxZ = bounds.max.z + minSpacing;
    const anchors: { x: number; z: number }[] = [];
    for (let ix = -reach; ix <= reach; ix++) {
      for (let iz = -reach; iz <= reach; iz++) {
        if (ix === 0 && iz === 0) continue;
        const neighborX = centerX + (ix * chunkSize);
        const neighborZ = centerZ + (iz * chunkSize);
        if (this._chunkOrder(neighborX, neighborZ, centerX, centerZ) >= 0) continue;
        if (!this._chunkCenterInWorld(neighborX, neighborZ)) continue;

        for (const point of this._localCandidates(neighborX, neighborZ)) {
          if (point.x < minX || point.x > maxX || point.z < minZ || point.z > maxZ) continue;
          anchors.push(point);
        }
      }
    }
    return anchors;
  }

  private _chunkSeed(centerX: number, centerZ: number): number {
    return ((centerX * 73856093) ^ (centerZ * 19349663) ^ this.config.randomSeed) >>> 0;
  }

  private _chunkCenterInWorld(centerX: number, centerZ: number): boolean {
    return centerX >= this.worldOrigin.x
      && centerX <= this.worldOrigin.x + this.worldSizeX
      && centerZ >= this.worldOrigin.y
      && centerZ <= this.worldOrigin.y + this.worldSizeZ;
  }

  /** Negative when the first chunk is the one that keeps its points. */
  private _chunkOrder(ax: number, az: number, bx: number, bz: number): number {
    if (ax !== bx) return ax < bx ? -1 : 1;
    if (az !== bz) return az < bz ? -1 : 1;
    return 0;
  }

  private async extractTextureData(texture: THREE.Texture): Promise<Uint8Array> {
    const canvas = document.createElement('canvas');
    const img = texture.image as HTMLImageElement;
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    return new Uint8Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
  }

  private resolveDataDimensions(
    data: Uint8Array | Uint8ClampedArray,
    size?: [number, number]
  ): { width: number; height: number } {
    if (size && size[0] > 0 && size[1] > 0) {
      return { width: size[0], height: size[1] };
    }

    const pixelCount = Math.floor(data.length / 4);
    const side = Math.floor(Math.sqrt(pixelCount));
    if (side > 0 && side * side === pixelCount) {
      return { width: side, height: side };
    }

    return { width: 0, height: 0 };
  }

  private resolveFloatDimensions(
    data: Float32Array,
    size?: [number, number]
  ): { width: number; height: number } {
    if (size && size[0] > 0 && size[1] > 0) {
      return { width: size[0], height: size[1] };
    }

    const side = Math.floor(Math.sqrt(data.length));
    if (side > 0 && side * side === data.length) {
      return { width: side, height: side };
    }

    return { width: 0, height: 0 };
  }

  private worldToUV(worldX: number, worldZ: number): { u: number; v: number } {
    return {
      u: (worldX - this.worldOrigin.x) / this.worldSizeX,
      v: (worldZ - this.worldOrigin.y) / this.worldSizeZ
    };
  }

  /**
   * Update heightmap buffer/scale in-place without recreating the scatter system.
   */
  updateHeightSource(
    source: {
      heightMapData?: Uint8Array | Uint8ClampedArray;
      heightMapFloats?: Float32Array | null;
      heightMapSize?: [number, number];
      heightMapScale?: number;
    },
    regenerate = false,
  ): void {
    if ('heightMapFloats' in source) {
      this.heightMapFloats = source.heightMapFloats ?? null;
    }
    if (source.heightMapData) {
      this.heightMapData = source.heightMapData;
      const dims = this.resolveDataDimensions(source.heightMapData, source.heightMapSize);
      this.heightMapWidth = dims.width;
      this.heightMapHeight = dims.height;
    } else if (source.heightMapFloats) {
      const dims = this.resolveFloatDimensions(source.heightMapFloats, source.heightMapSize);
      this.heightMapWidth = dims.width;
      this.heightMapHeight = dims.height;
    }
    if (source.heightMapScale !== undefined && Number.isFinite(source.heightMapScale)) {
      this.heightMapScale = source.heightMapScale;
    }
    this._placementMemo.clear();
    if (regenerate && this.isInitialized) {
      this.regenerateAll();
    }
  }

  private sampleHeightBilinear(x: number, z: number): number | null {
    if (!this.heightMapData && !this.heightMapFloats) return 0;
    const { u, v } = this.worldToUV(x, z);
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;

    if (this.heightMapWidth <= 0 || this.heightMapHeight <= 0) {
      return 0;
    }

    const fx = u * (this.heightMapWidth - 1);
    const fy = (1 - v) * (this.heightMapHeight - 1);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(this.heightMapWidth - 1, x0 + 1);
    const y1 = Math.min(this.heightMapHeight - 1, y0 + 1);
    const tx = fx - x0;
    const ty = fy - y0;

    if (this.heightMapFloats && this.heightMapFloats.length >= this.heightMapWidth * this.heightMapHeight) {
      const w = this.heightMapWidth;
      const h00 = this.heightMapFloats[y0 * w + x0];
      const h10 = this.heightMapFloats[y0 * w + x1];
      const h01 = this.heightMapFloats[y1 * w + x0];
      const h11 = this.heightMapFloats[y1 * w + x1];
      const h0 = h00 + (h10 - h00) * tx;
      const h1 = h01 + (h11 - h01) * tx;
      return h0 + (h1 - h0) * ty;
    }

    if (!this.heightMapData) return 0;
    const h00 = this.heightMapData[(y0 * this.heightMapWidth + x0) * 4] / 255;
    const h10 = this.heightMapData[(y0 * this.heightMapWidth + x1) * 4] / 255;
    const h01 = this.heightMapData[(y1 * this.heightMapWidth + x0) * 4] / 255;
    const h11 = this.heightMapData[(y1 * this.heightMapWidth + x1) * 4] / 255;

    const h0 = h00 + (h10 - h00) * tx;
    const h1 = h01 + (h11 - h01) * tx;
    return (h0 + (h1 - h0) * ty) * this.heightMapScale;
  }

  private sampleHeight(x: number, z: number): number | null {
    return this.sampleHeightBilinear(x, z);
  }

  private sampleNormal(x: number, z: number): THREE.Vector3 {
    if (!this.heightMapData && !this.heightMapFloats) return new THREE.Vector3(0, 1, 0);

    const deltaX = this.heightMapWidth > 1 ? Math.max(0.25, this.worldSizeX / (this.heightMapWidth - 1)) : 1;
    const deltaZ = this.heightMapHeight > 1 ? Math.max(0.25, this.worldSizeZ / (this.heightMapHeight - 1)) : 1;
    const minX = this.worldOrigin.x;
    const maxX = minX + this.worldSizeX;
    const minZ = this.worldOrigin.y;
    const maxZ = minZ + this.worldSizeZ;

    const xL = Math.max(minX, x - deltaX);
    const xR = Math.min(maxX, x + deltaX);
    const zD = Math.max(minZ, z - deltaZ);
    const zU = Math.min(maxZ, z + deltaZ);

    const hL = this.sampleHeightBilinear(xL, z) ?? 0;
    const hR = this.sampleHeightBilinear(xR, z) ?? 0;
    const hD = this.sampleHeightBilinear(x, zD) ?? 0;
    const hU = this.sampleHeightBilinear(x, zU) ?? 0;

    const spanX = Math.max(1e-4, xR - xL);
    const spanZ = Math.max(1e-4, zU - zD);
    return new THREE.Vector3((hL - hR) / spanX, 1, (hD - hU) / spanZ).normalize();
  }

  private calculateSlope(normal: THREE.Vector3): number {
    return THREE.MathUtils.radToDeg(Math.acos(normal.y));
  }

  private checkMask(x: number, z: number): boolean {
    if (!this.maskMapData) return true;
    const { u, v } = this.worldToUV(x, z);
    if (u < 0 || u > 1 || v < 0 || v > 1) return false;

    if (this.maskMapWidth <= 0 || this.maskMapHeight <= 0) {
      return true;
    }
    const px = Math.floor(u * (this.maskMapWidth - 1));
    const py = Math.floor((1 - v) * (this.maskMapHeight - 1));

    return this.maskMapData[(py * this.maskMapWidth + px) * 4] > 128;
  }
}
