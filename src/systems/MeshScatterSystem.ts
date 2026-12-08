import * as THREE from 'three';
// @ts-ignore - MeshSurfaceSampler types may not be available
import { MeshSurfaceSampler } from 'three/examples/jsm/math/MeshSurfaceSampler.js';
import { BaseScatterSystem, BaseScatterConfig, ChunkData } from '../core';
import { SeededRandom, violatesMinSpacing } from '../utils';

/**
 * Configuration for mesh surface scatter
 */
export interface MeshScatterConfig extends BaseScatterConfig {
  /** Mesh to scatter instances on */
  surfaceMesh: THREE.Mesh;
  /** Maximum slope in degrees for placement */
  slopeLimit?: number;
}

/**
 * Scatter system using THREE.MeshSurfaceSampler for mesh-based distribution
 */
export class MeshScatterSystem extends BaseScatterSystem {
  private surfaceMesh: THREE.Mesh;
  private surfaceNormalMatrix: THREE.Matrix3 = new THREE.Matrix3();
  private meshSampler: MeshSurfaceSampler;
  private meshBounds: THREE.Box3;
  private slopeLimit: number;

  constructor(config: MeshScatterConfig) {
    super(config);
    this.slopeLimit = config.slopeLimit ?? 45;
    this.surfaceMesh = config.surfaceMesh;
    this.surfaceMesh.updateMatrixWorld(true);
    this.surfaceNormalMatrix.getNormalMatrix(this.surfaceMesh.matrixWorld);

    this.meshSampler = new MeshSurfaceSampler(config.surfaceMesh)
      .setWeightAttribute(null)
      .build();
    this.meshBounds = new THREE.Box3().setFromObject(config.surfaceMesh);

    this.init();
  }

  protected async initializeDistribution(): Promise<void> {
    // No async initialization needed for mesh
  }

  protected updateChunks(): void {
    const camera = this.getCurrentCamera();
    if (!camera) return;
    const cameraPos = camera.position;
    const residentRange = this.getResidentRange();
    const retain = this.isRetentionEnabled();
    const chunkSize = this.config.chunkSize;

    const residents: Array<{
      key: string;
      x: number;
      z: number;
      bounds: THREE.Box3;
      scatterVisible: boolean;
    }> = [];
    const residentKeys = new Set<string>();

    const minX = Math.floor(this.meshBounds.min.x / chunkSize) * chunkSize;
    const maxX = Math.ceil(this.meshBounds.max.x / chunkSize) * chunkSize;
    const minZ = Math.floor(this.meshBounds.min.z / chunkSize) * chunkSize;
    const maxZ = Math.ceil(this.meshBounds.max.z / chunkSize) * chunkSize;

    for (let x = minX; x <= maxX; x += chunkSize) {
      for (let z = minZ; z <= maxZ; z += chunkSize) {
        const chunkX = x + chunkSize / 2;
        const chunkZ = z + chunkSize / 2;

        const dx = chunkX - cameraPos.x;
        const dz = chunkZ - cameraPos.z;
        const distance = Math.sqrt(dx * dx + dz * dz);

        if (distance <= residentRange) {
          const chunkBounds = new THREE.Box3(
            new THREE.Vector3(chunkX - chunkSize / 2, this.meshBounds.min.y, chunkZ - chunkSize / 2),
            new THREE.Vector3(chunkX + chunkSize / 2, this.meshBounds.max.y, chunkZ + chunkSize / 2)
          );
          const scatterVisible = this.isChunkScatterVisible(chunkX, chunkZ, chunkBounds);
          if (!retain && !scatterVisible) continue;

          const key = this.getChunkKey(chunkX, chunkZ);
          residentKeys.add(key);
          residents.push({ key, x: chunkX, z: chunkZ, bounds: chunkBounds, scatterVisible });
        }
      }
    }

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
    const halfSize = this.config.chunkSize / 2;
    const chunkBounds = new THREE.Box3(
      new THREE.Vector3(centerX - halfSize, -Infinity, centerZ - halfSize),
      new THREE.Vector3(centerX + halfSize, Infinity, centerZ + halfSize)
    );

    const chunkArea = this.config.chunkSize * this.config.chunkSize;
    const lodMultiplier = this.getLODDensityMultiplier(centerX, centerZ);
    chunk.populatedLodMultiplier = lodMultiplier;
    const targetCount = Math.floor(chunkArea * this.config.density * lodMultiplier);

    const chunkSeed = ((centerX * 73856093) ^ (centerZ * 19349663) ^ this.config.randomSeed) >>> 0;
    const rng = new SeededRandom(chunkSeed);
    const minSpacing = this.config.minSpacing;
    const placedPoints: { x: number; z: number }[] = [];
    const neighborAnchors: { x: number; z: number }[] = [];
    if (minSpacing > 0) {
      const minAX = centerX - halfSize - minSpacing;
      const maxAX = centerX + halfSize + minSpacing;
      const minAZ = centerZ - halfSize - minSpacing;
      const maxAZ = centerZ + halfSize + minSpacing;
      for (const other of this.chunks.values()) {
        if (!other.isActive || other === chunk || !other.placedPoints?.length) continue;
        for (const pt of other.placedPoints) {
          if (pt.x >= minAX && pt.x <= maxAX && pt.z >= minAZ && pt.z <= maxAZ) {
            neighborAnchors.push(pt);
          }
        }
      }
    }

    let placed = 0;
    let attempts = 0;
    const meshSize = this.meshBounds.getSize(new THREE.Vector3());
    const meshArea = Math.max(chunkArea, meshSize.x * meshSize.z);
    const areaRatio = Math.max(1, meshArea / Math.max(1, chunkArea));
    const maxAttempts = Math.min(200000, Math.max(targetCount * 8, Math.ceil(targetCount * 6 * areaRatio)));

    const position = new THREE.Vector3();
    const normal = new THREE.Vector3();

    while (placed < targetCount && attempts < maxAttempts) {
      attempts++;

      this.meshSampler.sample(position, normal);
      position.applyMatrix4(this.surfaceMesh.matrixWorld);
      normal.applyMatrix3(this.surfaceNormalMatrix).normalize();

      if (!chunkBounds.containsPoint(position)) continue;
      if (
        violatesMinSpacing(position.x, position.z, placedPoints, minSpacing)
        || violatesMinSpacing(position.x, position.z, neighborAnchors, minSpacing)
      ) {
        continue;
      }

      const slope = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(normal.y, -1, 1)));
      if (slope > this.slopeLimit) continue;

      const weight = this.evaluatePlacementWeight(
        position.x,
        position.y,
        position.z,
        slope,
        chunk.noiseGenerator!,
      );
      if (!this.passesPlacementWeight(weight, position.x, position.z, rng)) continue;

      const instanceId = this.instancePool.acquire();
      if (instanceId === null) {
        chunk.starvedGeneration = this.instancePool.getReleaseGeneration();
        break;
      }

      const transform = this.createInstanceTransform(
        position.clone(),
        rng,
        normal,
        chunk.noiseGenerator ?? undefined,
        weight,
        slope,
      );

      this.converter.setInstanceTransform(instanceId, transform.position, transform.rotation, transform.scale);
      chunk.instances.push(instanceId);
      placedPoints.push({ x: position.x, z: position.z });
      placed++;
    }
    chunk.placedPoints = placedPoints;
  }

  /**
   * Update the surface mesh and regenerate
   */
  updateMesh(mesh: THREE.Mesh): void {
    this.surfaceMesh = mesh;
    this.surfaceMesh.updateMatrixWorld(true);
    this.surfaceNormalMatrix.getNormalMatrix(this.surfaceMesh.matrixWorld);
    this.meshSampler = new MeshSurfaceSampler(mesh)
      .setWeightAttribute(null)
      .build();
    this.meshBounds = new THREE.Box3().setFromObject(mesh);
    this.regenerateAll();
  }
}
