import * as THREE from 'three';

export interface AlphaMaskImageData {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

export interface UVPoint {
  u: number;
  v: number;
}

export interface OpacityCutoutProjection {
  position: [number, number, number];
  normal?: [number, number, number];
}

export interface OpacityCutoutOptions {
  /** Threshold in 0..1 above which a texel is considered opaque (default: 0.3). */
  alphaThreshold?: number;
  /** Channel to sample from RGBA pixel data (default: 'a'). */
  channel?: 'a' | 'r' | 'g' | 'b' | 'luminance';
  /** Polygon simplification tolerance in UV space (default: 0.012). */
  simplifyTolerance?: number;
  /** Binary dilation iterations in grid cells to keep a safety margin around opaque texels (default: 1). */
  padding?: number;
  /** Maximum raster grid resolution used for contour extraction (default: 96). */
  maxGridSize?: number;
  /** Optional UV edge refinement steps (`maxEdge = 1 / interiorGridSteps`) for curved projections (default: 0). */
  interiorGridSteps?: number;
  /** Minimum contour area in UV^2 to retain (default: 0.0004). */
  minComponentArea?: number;
  /** Optional UV -> 3D projection function. Defaults to a centered unit XY plane. */
  project?: (u: number, v: number) => OpacityCutoutProjection;
}

export interface OpacityCutoutResult {
  geometry: THREE.BufferGeometry;
  contours: Array<Array<UVPoint>>;
  triangleCount: number;
  vertexCount: number;
  opaqueCoverage: number;
}

export interface CutMeshByOpacityOptions extends OpacityCutoutOptions {
  /** Keep alpha testing enabled (for tight-trimmed hybrid cards) instead of converting to opaque. */
  keepAlphaTest?: boolean;
  /** Alpha cutoff applied when `keepAlphaTest` is true (defaults to `alphaThreshold`). */
  alphaTest?: number;
}

/**
 * Dilate RGB values from opaque pixels into adjacent transparent pixels (in-place)
 * so linear texture filtering along opaque cutout edges never samples black `(0,0,0)`.
 */
export function bleedTransparentEdgeColors(
  imageData: AlphaMaskImageData,
  options: { alphaThreshold?: number; iterations?: number; setOpaqueAlpha?: boolean } = {},
): void {
  const width = Math.max(1, Math.floor(imageData.width));
  const height = Math.max(1, Math.floor(imageData.height));
  const data = imageData.data;
  if (!data || data.length < width * height * 4) return;

  const thresholdByte = Math.round(clamp01(options.alphaThreshold ?? 0.2) * 255);
  const iterations = Math.max(1, Math.min(16, Math.floor(options.iterations ?? 6)));
  const count = width * height;

  let known = new Uint8Array(count);
  let rgb = new Uint8Array(count * 3);
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    if (data[o + 3] >= thresholdByte) {
      known[i] = 1;
      rgb[i * 3] = data[o];
      rgb[i * 3 + 1] = data[o + 1];
      rgb[i * 3 + 2] = data[o + 2];
    }
  }

  for (let iter = 0; iter < iterations; iter++) {
    const nextKnown = new Uint8Array(known);
    const nextRgb = new Uint8Array(rgb);
    let changed = false;

    for (let y = 0; y < height; y++) {
      const yMin = Math.max(0, y - 1);
      const yMax = Math.min(height - 1, y + 1);
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (known[idx]) continue;

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let hits = 0;
        const xMin = Math.max(0, x - 1);
        const xMax = Math.min(width - 1, x + 1);
        for (let ny = yMin; ny <= yMax; ny++) {
          const row = ny * width;
          for (let nx = xMin; nx <= xMax; nx++) {
            const nIdx = row + nx;
            if (!known[nIdx]) continue;
            rSum += rgb[nIdx * 3];
            gSum += rgb[nIdx * 3 + 1];
            bSum += rgb[nIdx * 3 + 2];
            hits++;
          }
        }
        if (hits > 0) {
          nextKnown[idx] = 1;
          nextRgb[idx * 3] = Math.round(rSum / hits);
          nextRgb[idx * 3 + 1] = Math.round(gSum / hits);
          nextRgb[idx * 3 + 2] = Math.round(bSum / hits);
          changed = true;
        }
      }
    }

    known = nextKnown;
    rgb = nextRgb;
    if (!changed) break;
  }

  for (let i = 0; i < count; i++) {
    if (!known[i]) continue;
    const o = i * 4;
    if (data[o + 3] < thresholdByte) {
      data[o] = rgb[i * 3];
      data[o + 1] = rgb[i * 3 + 1];
      data[o + 2] = rgb[i * 3 + 2];
      if (options.setOpaqueAlpha) {
        data[o + 3] = 255;
      }
    }
  }
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function sampleChannel(
  data: Uint8Array | Uint8ClampedArray,
  offset: number,
  channel: NonNullable<OpacityCutoutOptions['channel']>,
): number {
  switch (channel) {
    case 'r':
      return data[offset];
    case 'g':
      return data[offset + 1];
    case 'b':
      return data[offset + 2];
    case 'luminance':
      return 0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2];
    case 'a':
    default:
      return data[offset + 3];
  }
}

function signedAreaUV(points: readonly UVPoint[]): number {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    area += a.u * b.v - b.u * a.v;
  }
  return area * 0.5;
}

function pointInPolygonUV(point: UVPoint, polygon: readonly UVPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].u;
    const yi = polygon[i].v;
    const xj = polygon[j].u;
    const yj = polygon[j].v;
    const intersect = (yi > point.v) !== (yj > point.v)
      && point.u < ((xj - xi) * (point.v - yi)) / ((yj - yi) || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointToSegmentDistSq(p: UVPoint, a: UVPoint, b: UVPoint): number {
  const dx = b.u - a.u;
  const dy = b.v - a.v;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    return (p.u - a.u) ** 2 + (p.v - a.v) ** 2;
  }
  const t = clamp01(((p.u - a.u) * dx + (p.v - a.v) * dy) / lenSq);
  const px = a.u + t * dx;
  const py = a.v + t * dy;
  return (p.u - px) ** 2 + (p.v - py) ** 2;
}

function rdpOpen(points: readonly UVPoint[], start: number, end: number, tolSq: number, keep: Uint8Array): void {
  if (end <= start + 1) return;
  let maxDistSq = -1;
  let maxIndex = -1;
  const a = points[start];
  const b = points[end];
  for (let i = start + 1; i < end; i++) {
    const distSq = pointToSegmentDistSq(points[i], a, b);
    if (distSq > maxDistSq) {
      maxDistSq = distSq;
      maxIndex = i;
    }
  }
  if (maxDistSq > tolSq && maxIndex !== -1) {
    keep[maxIndex] = 1;
    rdpOpen(points, start, maxIndex, tolSq, keep);
    rdpOpen(points, maxIndex, end, tolSq, keep);
  }
}

function simplifyClosedPolygon(points: readonly UVPoint[], tolerance: number): UVPoint[] {
  if (points.length <= 4 || tolerance <= 0) {
    return points.slice();
  }

  // Pick the farthest pair on the loop to split symmetrically into two open chains.
  let anchorA = 0;
  let anchorB = Math.floor(points.length / 2);
  let bestDistSq = -1;
  const step = Math.max(1, Math.floor(points.length / 32));
  for (let i = 0; i < points.length; i += step) {
    for (let j = i + 1; j < points.length; j += step) {
      const du = points[i].u - points[j].u;
      const dv = points[i].v - points[j].v;
      const d2 = du * du + dv * dv;
      if (d2 > bestDistSq) {
        bestDistSq = d2;
        anchorA = i;
        anchorB = j;
      }
    }
  }

  const ordered: UVPoint[] = [];
  for (let k = 0; k < points.length; k++) {
    ordered.push(points[(anchorA + k) % points.length]);
  }
  const splitIdx = (anchorB - anchorA + points.length) % points.length;
  if (splitIdx <= 0 || splitIdx >= ordered.length - 1) {
    return points.slice();
  }

  const chain1 = ordered.slice(0, splitIdx + 1);
  const chain2 = ordered.slice(splitIdx).concat([ordered[0]]);

  const tolSq = tolerance * tolerance;
  const keep1 = new Uint8Array(chain1.length);
  keep1[0] = 1;
  keep1[chain1.length - 1] = 1;
  rdpOpen(chain1, 0, chain1.length - 1, tolSq, keep1);

  const keep2 = new Uint8Array(chain2.length);
  keep2[0] = 1;
  keep2[chain2.length - 1] = 1;
  rdpOpen(chain2, 0, chain2.length - 1, tolSq, keep2);

  const result: UVPoint[] = [];
  for (let i = 0; i < chain1.length - 1; i++) {
    if (keep1[i]) result.push(chain1[i]);
  }
  for (let i = 0; i < chain2.length - 1; i++) {
    if (keep2[i]) result.push(chain2[i]);
  }

  // Deduplicate adjacent identical vertices.
  const deduped: UVPoint[] = [];
  for (const pt of result) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(pt.u - prev.u, pt.v - prev.v) > 1e-6) {
      deduped.push(pt);
    }
  }
  if (deduped.length > 2) {
    const first = deduped[0];
    const last = deduped[deduped.length - 1];
    if (Math.hypot(first.u - last.u, first.v - last.v) <= 1e-6) {
      deduped.pop();
    }
  }
  return deduped;
}

function dilateBinaryGrid(grid: Uint8Array, width: number, height: number, iterations: number): Uint8Array {
  let current: Uint8Array = grid;
  for (let iter = 0; iter < iterations; iter++) {
    const next: Uint8Array = new Uint8Array(current.length);
    for (let y = 0; y < height; y++) {
      const yMin = Math.max(0, y - 1);
      const yMax = Math.min(height - 1, y + 1);
      for (let x = 0; x < width; x++) {
        if (current[y * width + x]) {
          next[y * width + x] = 1;
          continue;
        }
        const xMin = Math.max(0, x - 1);
        const xMax = Math.min(width - 1, x + 1);
        let hit = 0;
        for (let ny = yMin; ny <= yMax && !hit; ny++) {
          for (let nx = xMin; nx <= xMax; nx++) {
            if (current[ny * width + nx]) {
              hit = 1;
              break;
            }
          }
        }
        next[y * width + x] = hit;
      }
    }
    current = next;
  }
  return current;
}

interface RawSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * Extract closed UV-space contours (outer boundaries and holes) from an RGBA alpha mask.
 * Uses max-pooled downsampling so thin stems/petals survive, optional morphological padding,
 * Marching Squares contour extraction, and closed-loop Ramer-Douglas-Peucker simplification.
 */
export function extractAlphaContours(
  imageData: AlphaMaskImageData,
  options: OpacityCutoutOptions = {},
): Array<Array<UVPoint>> {
  const srcW = Math.max(1, Math.floor(imageData.width));
  const srcH = Math.max(1, Math.floor(imageData.height));
  if (!imageData.data || imageData.data.length < srcW * srcH * 4) {
    return [];
  }

  const maxGrid = Math.max(16, Math.min(256, Math.floor(options.maxGridSize ?? 96)));
  const scale = Math.min(1, maxGrid / Math.max(srcW, srcH));
  const gw = Math.max(4, Math.round(srcW * scale));
  const gh = Math.max(4, Math.round(srcH * scale));
  const threshold = clamp01(options.alphaThreshold ?? 0.3) * 255;
  const channel = options.channel ?? 'a';
  const padding = Math.max(0, Math.min(4, Math.floor(options.padding ?? 1)));
  const simplifyTolerance = Math.max(0, options.simplifyTolerance ?? 0.012);
  const minArea = Math.max(0, options.minComponentArea ?? 0.0004);

  let binary: Uint8Array = new Uint8Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const sy0 = Math.floor((gy * srcH) / gh);
    const sy1 = Math.max(sy0 + 1, Math.ceil(((gy + 1) * srcH) / gh));
    for (let gx = 0; gx < gw; gx++) {
      const sx0 = Math.floor((gx * srcW) / gw);
      const sx1 = Math.max(sx0 + 1, Math.ceil(((gx + 1) * srcW) / gw));
      let maxVal = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const rowOffset = sy * srcW;
        for (let sx = sx0; sx < sx1; sx++) {
          const val = sampleChannel(imageData.data, (rowOffset + sx) * 4, channel);
          if (val > maxVal) maxVal = val;
        }
      }
      if (maxVal >= threshold) {
        binary[gy * gw + gx] = 1;
      }
    }
  }

  if (padding > 0) {
    binary = dilateBinaryGrid(binary, gw, gh, padding);
  }

  // Pad with a 1-cell border of zeros so silhouettes touching the edge form closed loops.
  const pw = gw + 2;
  const ph = gh + 2;
  const padded = new Uint8Array(pw * ph);
  for (let y = 0; y < gh; y++) {
    padded.set(binary.subarray(y * gw, (y + 1) * gw), (y + 1) * pw + 1);
  }

  const segments: RawSegment[] = [];
  const pushEdge = (x1: number, y1: number, x2: number, y2: number) => {
    segments.push({ x1, y1, x2, y2 });
  };

  // Marching squares in padded grid (y down). Orientation keeps solid cells on the right
  // in image space, which becomes CCW in Three.js UV space (where v = 1 - y / gh).
  for (let cy = 0; cy < ph - 1; cy++) {
    for (let cx = 0; cx < pw - 1; cx++) {
      const tl = padded[cy * pw + cx];
      const tr = padded[cy * pw + cx + 1];
      const br = padded[(cy + 1) * pw + cx + 1];
      const bl = padded[(cy + 1) * pw + cx];
      const code = (tl << 3) | (tr << 2) | (br << 1) | bl;
      if (code === 0 || code === 15) continue;

      const topX = cx + 0.5;
      const topY = cy;
      const rightX = cx + 1;
      const rightY = cy + 0.5;
      const bottomX = cx + 0.5;
      const bottomY = cy + 1;
      const leftX = cx;
      const leftY = cy + 0.5;

      switch (code) {
        case 1: pushEdge(leftX, leftY, bottomX, bottomY); break;
        case 2: pushEdge(bottomX, bottomY, rightX, rightY); break;
        case 3: pushEdge(leftX, leftY, rightX, rightY); break;
        case 4: pushEdge(rightX, rightY, topX, topY); break;
        case 5:
          pushEdge(leftX, leftY, topX, topY);
          pushEdge(rightX, rightY, bottomX, bottomY);
          break;
        case 6: pushEdge(bottomX, bottomY, topX, topY); break;
        case 7: pushEdge(leftX, leftY, topX, topY); break;
        case 8: pushEdge(topX, topY, leftX, leftY); break;
        case 9: pushEdge(topX, topY, bottomX, bottomY); break;
        case 10:
          pushEdge(topX, topY, rightX, rightY);
          pushEdge(bottomX, bottomY, leftX, leftY);
          break;
        case 11: pushEdge(topX, topY, rightX, rightY); break;
        case 12: pushEdge(rightX, rightY, leftX, leftY); break;
        case 13: pushEdge(rightX, rightY, bottomX, bottomY); break;
        case 14: pushEdge(bottomX, bottomY, leftX, leftY); break;
      }
    }
  }

  if (segments.length === 0) {
    return [];
  }

  const keyFor = (x: number, y: number) => `${Math.round(x * 2)},${Math.round(y * 2)}`;
  const adj = new Map<string, number[]>();
  for (let i = 0; i < segments.length; i++) {
    const key = keyFor(segments[i].x1, segments[i].y1);
    const list = adj.get(key);
    if (list) list.push(i);
    else adj.set(key, [i]);
  }

  const used = new Uint8Array(segments.length);
  const contours: Array<Array<UVPoint>> = [];

  for (let i = 0; i < segments.length; i++) {
    if (used[i]) continue;
    const rawLoop: UVPoint[] = [];
    let currentIndex = i;
    const startKey = keyFor(segments[i].x1, segments[i].y1);

    while (currentIndex !== -1 && !used[currentIndex]) {
      used[currentIndex] = 1;
      const seg = segments[currentIndex];
      const u = clamp01((seg.x1 - 1) / gw);
      const v = clamp01(1 - (seg.y1 - 1) / gh);
      rawLoop.push({ u, v });

      const nextKey = keyFor(seg.x2, seg.y2);
      if (nextKey === startKey) {
        break;
      }

      const candidates = adj.get(nextKey);
      let nextIndex = -1;
      if (candidates) {
        for (const candidate of candidates) {
          if (!used[candidate]) {
            nextIndex = candidate;
            break;
          }
        }
      }
      currentIndex = nextIndex;
    }

    if (rawLoop.length < 3) continue;
    const simplified = simplifyClosedPolygon(rawLoop, simplifyTolerance);
    if (simplified.length < 3) continue;
    if (Math.abs(signedAreaUV(simplified)) < minArea) continue;
    contours.push(simplified);
  }

  return contours;
}

interface ClassifiedShape {
  outer: UVPoint[];
  holes: UVPoint[][];
}

function findInteriorProbeUV(contour: readonly UVPoint[]): UVPoint {
  const n = contour.length;
  if (n < 3) return contour[0] ?? { u: 0.5, v: 0.5 };

  let cx = 0;
  let cy = 0;
  for (const p of contour) {
    cx += p.u;
    cy += p.v;
  }
  const centroid = { u: cx / n, v: cy / n };
  let minEdgeSq = Infinity;
  for (let i = 0; i < n; i++) {
    const dSq = pointToSegmentDistSq(centroid, contour[i], contour[(i + 1) % n]);
    if (dSq < minEdgeSq) minEdgeSq = dSq;
  }
  if (minEdgeSq > 1e-10 && pointInPolygonUV(centroid, contour)) {
    return centroid;
  }

  // Fallback: nudge midpoint of longest edge inward along polygon normal.
  let bestLenSq = -1;
  let bestA = contour[0];
  let bestB = contour[1];
  for (let i = 0; i < n; i++) {
    const a = contour[i];
    const b = contour[(i + 1) % n];
    const lenSq = (b.u - a.u) ** 2 + (b.v - a.v) ** 2;
    if (lenSq > bestLenSq) {
      bestLenSq = lenSq;
      bestA = a;
      bestB = b;
    }
  }
  const len = Math.sqrt(Math.max(1e-12, bestLenSq));
  const areaSign = signedAreaUV(contour) >= 0 ? 1 : -1;
  const nx = (-(bestB.v - bestA.v) / len) * areaSign;
  const ny = ((bestB.u - bestA.u) / len) * areaSign;
  const mu = (bestA.u + bestB.u) * 0.5;
  const mv = (bestA.v + bestB.v) * 0.5;
  for (const eps of [1e-4, 5e-4, 2e-3, -1e-4, -5e-4]) {
    const candidate = { u: clamp01(mu + nx * eps), v: clamp01(mv + ny * eps) };
    if (pointInPolygonUV(candidate, contour)) {
      return candidate;
    }
  }
  return contour[0];
}

function classifyContours(contours: readonly UVPoint[][]): ClassifiedShape[] {
  if (contours.length === 0) return [];

  const areas = contours.map((c) => Math.abs(signedAreaUV(c)));
  const probes = contours.map((c) => findInteriorProbeUV(c));
  const parents: number[] = contours.map(() => -1);
  const depths: number[] = contours.map(() => 0);

  for (let i = 0; i < contours.length; i++) {
    const probe = probes[i];
    let depth = 0;
    let bestParent = -1;
    let bestParentArea = Infinity;
    for (let j = 0; j < contours.length; j++) {
      if (i === j || areas[j] <= areas[i]) continue;
      if (pointInPolygonUV(probe, contours[j])) {
        depth++;
        if (areas[j] < bestParentArea) {
          bestParentArea = areas[j];
          bestParent = j;
        }
      }
    }
    depths[i] = depth;
    parents[i] = bestParent;
  }

  const shapeMap = new Map<number, ClassifiedShape>();
  for (let i = 0; i < contours.length; i++) {
    if (depths[i] % 2 === 0) {
      const outer = contours[i].slice();
      if (signedAreaUV(outer) < 0) outer.reverse();
      shapeMap.set(i, { outer, holes: [] });
    }
  }

  for (let i = 0; i < contours.length; i++) {
    if (depths[i] % 2 === 1) {
      const parentIdx = parents[i];
      const host = shapeMap.get(parentIdx);
      if (host) {
        const hole = contours[i].slice();
        if (signedAreaUV(hole) > 0) hole.reverse();
        host.holes.push(hole);
      }
    }
  }

  return Array.from(shapeMap.values());
}

function refineMeshUV(
  vertices: UVPoint[],
  triangles: Array<[number, number, number]>,
  maxEdge: number,
): void {
  const maxPasses = 4;
  const maxTriangles = 8000;
  const edgeKey = (a: number, b: number) => (a < b ? `${a}_${b}` : `${b}_${a}`);

  for (let pass = 0; pass < maxPasses && triangles.length < maxTriangles; pass++) {
    const edgeMidpoint = new Map<string, number>();

    const ensureMidpoint = (a: number, b: number): number => {
      const key = edgeKey(a, b);
      const existing = edgeMidpoint.get(key);
      if (existing !== undefined) return existing;
      const idx = vertices.length;
      vertices.push({
        u: (vertices[a].u + vertices[b].u) * 0.5,
        v: (vertices[a].v + vertices[b].v) * 0.5,
      });
      edgeMidpoint.set(key, idx);
      return idx;
    };

    // Phase 1: mark every edge exceeding maxEdge globally so shared edges agree.
    let splitBudget = maxTriangles - triangles.length;
    let markedAny = false;
    for (const [i0, i1, i2] of triangles) {
      if (splitBudget <= 0) break;
      const v0 = vertices[i0];
      const v1 = vertices[i1];
      const v2 = vertices[i2];
      const e01 = Math.hypot(v1.u - v0.u, v1.v - v0.v);
      const e12 = Math.hypot(v2.u - v1.u, v2.v - v1.v);
      const e20 = Math.hypot(v0.u - v2.u, v0.v - v2.v);
      if (e01 > maxEdge) {
        ensureMidpoint(i0, i1);
        markedAny = true;
      }
      if (e12 > maxEdge) {
        ensureMidpoint(i1, i2);
        markedAny = true;
      }
      if (e20 > maxEdge) {
        ensureMidpoint(i2, i0);
        markedAny = true;
      }
      if (e01 > maxEdge || e12 > maxEdge || e20 > maxEdge) {
        splitBudget -= 3;
      }
    }

    if (!markedAny) break;

    // Phase 2: conformal 1/2/3-edge split per triangle (zero T-junctions).
    const nextTriangles: Array<[number, number, number]> = [];
    for (const [i0, i1, i2] of triangles) {
      const m01 = edgeMidpoint.get(edgeKey(i0, i1));
      const m12 = edgeMidpoint.get(edgeKey(i1, i2));
      const m20 = edgeMidpoint.get(edgeKey(i2, i0));
      const mask = (m01 !== undefined ? 1 : 0) | (m12 !== undefined ? 2 : 0) | (m20 !== undefined ? 4 : 0);

      if (mask === 0) {
        nextTriangles.push([i0, i1, i2]);
      } else if (mask === 7) {
        nextTriangles.push([i0, m01!, m20!]);
        nextTriangles.push([m01!, i1, m12!]);
        nextTriangles.push([m20!, m12!, i2]);
        nextTriangles.push([m01!, m12!, m20!]);
      } else if (mask === 1 || mask === 2 || mask === 4) {
        // Rotate so (a, b) is the single split edge with midpoint m.
        const [a, b, c, m] = mask === 1
          ? [i0, i1, i2, m01!]
          : mask === 2
            ? [i1, i2, i0, m12!]
            : [i2, i0, i1, m20!];
        nextTriangles.push([a, m, c]);
        nextTriangles.push([m, b, c]);
      } else {
        // Rotate so (a, b) -> mAB and (a, c) -> mAC are split, (b, c) is unsplit.
        const [a, b, c, mAB, mAC] = mask === 5
          ? [i0, i1, i2, m01!, m20!]
          : mask === 3
            ? [i1, i2, i0, m12!, m01!]
            : [i2, i0, i1, m20!, m12!];
        nextTriangles.push([a, mAB, mAC]);
        const d1 = (vertices[mAB].u - vertices[c].u) ** 2 + (vertices[mAB].v - vertices[c].v) ** 2;
        const d2 = (vertices[b].u - vertices[mAC].u) ** 2 + (vertices[b].v - vertices[mAC].v) ** 2;
        if (d1 <= d2) {
          nextTriangles.push([mAB, b, c]);
          nextTriangles.push([mAB, c, mAC]);
        } else {
          nextTriangles.push([mAB, b, mAC]);
          nextTriangles.push([b, c, mAC]);
        }
      }
    }

    triangles.length = 0;
    for (const tri of nextTriangles) triangles.push(tri);
  }
}

function buildFallbackQuad(project?: OpacityCutoutOptions['project']): OpacityCutoutResult {
  const quadUVs: UVPoint[] = [
    { u: 0, v: 0 },
    { u: 1, v: 0 },
    { u: 1, v: 1 },
    { u: 0, v: 1 },
  ];
  return assembleCutoutGeometry(quadUVs, [[0, 1, 2], [0, 2, 3]], [quadUVs], 1, project);
}

function assembleCutoutGeometry(
  uvVertices: readonly UVPoint[],
  triangles: readonly [number, number, number][],
  contours: Array<Array<UVPoint>>,
  opaqueCoverage: number,
  project?: OpacityCutoutOptions['project'],
): OpacityCutoutResult {
  const positions = new Float32Array(uvVertices.length * 3);
  const uvs = new Float32Array(uvVertices.length * 2);
  const normals = new Float32Array(uvVertices.length * 3);
  let hasExplicitNormals = true;

  for (let i = 0; i < uvVertices.length; i++) {
    const { u, v } = uvVertices[i];
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
    if (project) {
      const projected = project(u, v);
      positions[i * 3] = projected.position[0];
      positions[i * 3 + 1] = projected.position[1];
      positions[i * 3 + 2] = projected.position[2];
      if (projected.normal) {
        normals[i * 3] = projected.normal[0];
        normals[i * 3 + 1] = projected.normal[1];
        normals[i * 3 + 2] = projected.normal[2];
      } else {
        hasExplicitNormals = false;
      }
    } else {
      positions[i * 3] = u - 0.5;
      positions[i * 3 + 1] = v - 0.5;
      positions[i * 3 + 2] = 0;
      normals[i * 3] = 0;
      normals[i * 3 + 1] = 0;
      normals[i * 3 + 2] = 1;
    }
  }

  const indices: number[] = [];
  for (const [a, b, c] of triangles) {
    indices.push(a, b, c);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  if (hasExplicitNormals) {
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  }
  geometry.setIndex(indices);
  if (!hasExplicitNormals) {
    geometry.computeVertexNormals();
  }
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return {
    geometry,
    contours,
    triangleCount: triangles.length,
    vertexCount: uvVertices.length,
    opaqueCoverage: clamp01(opaqueCoverage),
  };
}

/**
 * Convert an alpha mask image into a tight triangulated cutout BufferGeometry.
 * Can be rendered with an opaque material (no alpha testing/discard) while keeping UVs intact.
 */
export function buildOpacityCutoutGeometry(
  imageData: AlphaMaskImageData,
  options: OpacityCutoutOptions = {},
): OpacityCutoutResult {
  const contours = extractAlphaContours(imageData, options);
  const shapes = classifyContours(contours);
  if (shapes.length === 0) {
    return buildFallbackQuad(options.project);
  }

  const uvVertices: UVPoint[] = [];
  const triangles: Array<[number, number, number]> = [];

  for (const shape of shapes) {
    const outerVec = shape.outer.map((p) => new THREE.Vector2(p.u, p.v));
    const holeVecs = shape.holes.map((hole) => hole.map((p) => new THREE.Vector2(p.u, p.v)));
    const faces = THREE.ShapeUtils.triangulateShape(outerVec, holeVecs);
    if (faces.length === 0) continue;

    const baseIndex = uvVertices.length;
    for (const p of shape.outer) uvVertices.push(p);
    for (const hole of shape.holes) {
      for (const p of hole) uvVertices.push(p);
    }
    for (const [a, b, c] of faces) {
      triangles.push([baseIndex + a, baseIndex + b, baseIndex + c]);
    }
  }

  if (triangles.length === 0) {
    return buildFallbackQuad(options.project);
  }

  const interiorSteps = Math.floor(options.interiorGridSteps ?? 0);
  if (interiorSteps > 1) {
    refineMeshUV(uvVertices, triangles, 1 / interiorSteps);
  }

  let totalArea = 0;
  for (const [ia, ib, ic] of triangles) {
    const a = uvVertices[ia];
    const b = uvVertices[ib];
    const c = uvVertices[ic];
    totalArea += Math.abs((b.u - a.u) * (c.v - a.v) - (c.u - a.u) * (b.v - a.v)) * 0.5;
  }

  return assembleCutoutGeometry(uvVertices, triangles, contours, totalArea, options.project);
}

interface UVTriangleRef {
  i0: number;
  i1: number;
  i2: number;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  u2: number;
  v2: number;
}

function buildUVTriangleRefs(geometry: THREE.BufferGeometry): UVTriangleRef[] {
  const uv = geometry.getAttribute('uv');
  if (!uv) return [];
  const index = geometry.getIndex();
  const refs: UVTriangleRef[] = [];
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(uv.count / 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    refs.push({
      i0, i1, i2,
      u0: uv.getX(i0), v0: uv.getY(i0),
      u1: uv.getX(i1), v1: uv.getY(i1),
      u2: uv.getX(i2), v2: uv.getY(i2),
    });
  }
  return refs;
}

function barycentricInUV(
  u: number,
  v: number,
  tri: UVTriangleRef,
): { w0: number; w1: number; w2: number; penalty: number } {
  const v0x = tri.u1 - tri.u0;
  const v0y = tri.v1 - tri.v0;
  const v1x = tri.u2 - tri.u0;
  const v1y = tri.v2 - tri.v0;
  const v2x = u - tri.u0;
  const v2y = v - tri.v0;

  const denom = v0x * v1y - v1x * v0y;
  if (Math.abs(denom) < 1e-12) {
    return { w0: 1, w1: 0, w2: 0, penalty: Infinity };
  }
  const w1 = (v2x * v1y - v1x * v2y) / denom;
  const w2 = (v0x * v2y - v2x * v0y) / denom;
  const w0 = 1 - w1 - w2;
  const minW = Math.min(w0, w1, w2);
  const penalty = minW >= -1e-4 ? 0 : -minW;
  return { w0, w1, w2, penalty };
}

function partitionMeshUVComponents(
  srcGeom: THREE.BufferGeometry,
  uvRefs: UVTriangleRef[],
): UVTriangleRef[][] {
  if (uvRefs.length === 0) return [];
  const pos = srcGeom.getAttribute('position');
  const vertToTris = new Map<number, number[]>();
  const posToTris = new Map<string, number[]>();

  const posKey = (idx: number): string | null => {
    if (!pos) return null;
    return `${Math.round(pos.getX(idx) * 1e4)},${Math.round(pos.getY(idx) * 1e4)},${Math.round(pos.getZ(idx) * 1e4)}`;
  };

  for (let t = 0; t < uvRefs.length; t++) {
    const tri = uvRefs[t];
    for (const v of [tri.i0, tri.i1, tri.i2]) {
      const vl = vertToTris.get(v);
      if (vl) vl.push(t);
      else vertToTris.set(v, [t]);
      const pk = posKey(v);
      if (pk) {
        const pl = posToTris.get(pk);
        if (pl) pl.push(t);
        else posToTris.set(pk, [t]);
      }
    }
  }

  const visited = new Uint8Array(uvRefs.length);
  const components: UVTriangleRef[][] = [];
  for (let start = 0; start < uvRefs.length; start++) {
    if (visited[start]) continue;
    const queue = [start];
    visited[start] = 1;
    const comp: UVTriangleRef[] = [];
    while (queue.length > 0) {
      const t = queue.pop()!;
      const tri = uvRefs[t];
      comp.push(tri);
      for (const v of [tri.i0, tri.i1, tri.i2]) {
        const neighbors = vertToTris.get(v);
        if (neighbors) {
          for (const n of neighbors) {
            if (!visited[n]) {
              visited[n] = 1;
              queue.push(n);
            }
          }
        }
        const pk = posKey(v);
        const posNeighbors = pk ? posToTris.get(pk) : undefined;
        if (posNeighbors) {
          for (const n of posNeighbors) {
            if (!visited[n]) {
              visited[n] = 1;
              queue.push(n);
            }
          }
        }
      }
    }
    components.push(comp);
  }
  return components;
}

function mergeCutResults(results: OpacityCutoutResult[]): OpacityCutoutResult {
  if (results.length === 1) return results[0];

  const firstGeom = results[0].geometry;
  const attrNames = Object.keys(firstGeom.attributes);
  let totalVertices = 0;
  let totalTriangles = 0;
  for (const r of results) {
    totalVertices += r.geometry.getAttribute('position').count;
    totalTriangles += r.triangleCount;
  }

  const merged = new THREE.BufferGeometry();
  for (const name of attrNames) {
    const sample = firstGeom.getAttribute(name);
    if (!sample) continue;
    const itemSize = sample.itemSize;
    const buf = new Float32Array(totalVertices * itemSize);
    let offset = 0;
    for (const r of results) {
      const attr = r.geometry.getAttribute(name);
      if (attr && attr.itemSize === itemSize) {
        buf.set(attr.array as Float32Array, offset * itemSize);
      }
      offset += r.geometry.getAttribute('position').count;
    }
    merged.setAttribute(name, new THREE.BufferAttribute(buf, itemSize));
  }

  const indices: number[] = [];
  let vertexOffset = 0;
  for (const r of results) {
    const idx = r.geometry.getIndex();
    const vCount = r.geometry.getAttribute('position').count;
    if (idx) {
      for (let i = 0; i < idx.count; i++) {
        indices.push(idx.getX(i) + vertexOffset);
      }
    } else {
      for (let i = 0; i < vCount; i++) {
        indices.push(i + vertexOffset);
      }
    }
    vertexOffset += vCount;
    r.geometry.dispose();
  }
  merged.setIndex(indices);
  merged.computeBoundingBox();
  merged.computeBoundingSphere();

  const coverageSum = results.reduce((sum, r) => sum + r.opaqueCoverage, 0);
  return {
    geometry: merged,
    contours: results[0].contours,
    triangleCount: totalTriangles,
    vertexCount: totalVertices,
    opaqueCoverage: clamp01(coverageSum / results.length),
  };
}

/**
 * Cut an existing Three.js Mesh (such as a foliage card, fence, or flower) into a cutout mesh
 * matching an alpha mask while preserving UVs, surface curvature, and vertex wind attributes.
 * Supports both single planes and multi-card crossed meshes.
 */
export function cutMeshByOpacityMask(
  sourceMesh: THREE.Mesh,
  imageData: AlphaMaskImageData,
  options: CutMeshByOpacityOptions = {},
): { mesh: THREE.Mesh; result: OpacityCutoutResult } {
  const srcGeom = sourceMesh.geometry;
  const srcPos = srcGeom.getAttribute('position');
  const srcNorm = srcGeom.getAttribute('normal');
  const uvRefs = buildUVTriangleRefs(srcGeom);
  const components = options.project ? [uvRefs] : partitionMeshUVComponents(srcGeom, uvRefs);
  const customNames = Object.keys(srcGeom.attributes).filter(
    (name) => name !== 'position' && name !== 'normal' && name !== 'uv',
  );

  const cutComponent = (compRefs: UVTriangleRef[]): OpacityCutoutResult => {
    const lookupHit = (u: number, v: number): { tri: UVTriangleRef; w0: number; w1: number; w2: number } | null => {
      if (compRefs.length === 0) return null;
      let bestTri = compRefs[0];
      let bestW0 = 1;
      let bestW1 = 0;
      let bestW2 = 0;
      let bestPenalty = Infinity;
      for (const tri of compRefs) {
        const b = barycentricInUV(u, v, tri);
        if (b.penalty === 0) {
          return { tri, w0: b.w0, w1: b.w1, w2: b.w2 };
        }
        if (b.penalty < bestPenalty) {
          bestPenalty = b.penalty;
          bestTri = tri;
          bestW0 = b.w0;
          bestW1 = b.w1;
          bestW2 = b.w2;
        }
      }
      return { tri: bestTri, w0: bestW0, w1: bestW1, w2: bestW2 };
    };

    const compResult = buildOpacityCutoutGeometry(imageData, {
      ...options,
      project: options.project ?? ((u, v) => {
        const hit = lookupHit(u, v);
        if (!hit || !srcPos) {
          return { position: [u - 0.5, v - 0.5, 0], normal: [0, 0, 1] };
        }
        const { tri, w0, w1, w2 } = hit;
        const px = srcPos.getX(tri.i0) * w0 + srcPos.getX(tri.i1) * w1 + srcPos.getX(tri.i2) * w2;
        const py = srcPos.getY(tri.i0) * w0 + srcPos.getY(tri.i1) * w1 + srcPos.getY(tri.i2) * w2;
        const pz = srcPos.getZ(tri.i0) * w0 + srcPos.getZ(tri.i1) * w1 + srcPos.getZ(tri.i2) * w2;
        if (!srcNorm) {
          return { position: [px, py, pz] };
        }
        const nx = srcNorm.getX(tri.i0) * w0 + srcNorm.getX(tri.i1) * w1 + srcNorm.getX(tri.i2) * w2;
        const ny = srcNorm.getY(tri.i0) * w0 + srcNorm.getY(tri.i1) * w1 + srcNorm.getY(tri.i2) * w2;
        const nz = srcNorm.getZ(tri.i0) * w0 + srcNorm.getZ(tri.i1) * w1 + srcNorm.getZ(tri.i2) * w2;
        const len = Math.hypot(nx, ny, nz) || 1;
        return { position: [px, py, pz], normal: [nx / len, ny / len, nz / len] };
      }),
    });

    if (!options.project && compRefs.length > 0 && customNames.length > 0) {
      const outUV = compResult.geometry.getAttribute('uv');
      if (outUV) {
        const hits = Array.from({ length: outUV.count }, (_, idx) => lookupHit(outUV.getX(idx), outUV.getY(idx)));
        for (const name of customNames) {
          const srcAttr = srcGeom.getAttribute(name);
          if (!srcAttr) continue;
          const itemSize = srcAttr.itemSize;
          const outArray = new Float32Array(outUV.count * itemSize);
          for (let idx = 0; idx < outUV.count; idx++) {
            const hit = hits[idx];
            if (!hit) continue;
            const { tri, w0, w1, w2 } = hit;
            for (let c = 0; c < itemSize; c++) {
              const v0 = srcAttr.array[tri.i0 * itemSize + c] ?? 0;
              const v1 = srcAttr.array[tri.i1 * itemSize + c] ?? 0;
              const v2 = srcAttr.array[tri.i2 * itemSize + c] ?? 0;
              outArray[idx * itemSize + c] = v0 * w0 + v1 * w1 + v2 * w2;
            }
          }
          compResult.geometry.setAttribute(name, new THREE.BufferAttribute(outArray, itemSize));
        }
      }
    }
    return compResult;
  };

  const result = components.length > 1
    ? mergeCutResults(components.map(cutComponent))
    : cutComponent(components[0] ?? []);

  const baseMaterial = Array.isArray(sourceMesh.material) ? sourceMesh.material[0] : sourceMesh.material;
  const material = baseMaterial ? baseMaterial.clone() : new THREE.MeshStandardMaterial({ side: THREE.DoubleSide });
  if (!options.keepAlphaTest) {
    material.alphaTest = 0;
    material.transparent = false;
    if ('alphaToCoverage' in material) {
      (material as THREE.MeshStandardMaterial).alphaToCoverage = false;
    }
    material.premultipliedAlpha = false;
    material.needsUpdate = true;
  } else if (options.alphaTest !== undefined) {
    material.alphaTest = options.alphaTest;
    material.needsUpdate = true;
  }

  const mesh = new THREE.Mesh(result.geometry, material);
  mesh.name = sourceMesh.name;
  mesh.position.copy(sourceMesh.position);
  mesh.rotation.copy(sourceMesh.rotation);
  mesh.scale.copy(sourceMesh.scale);
  mesh.castShadow = sourceMesh.castShadow;
  mesh.receiveShadow = sourceMesh.receiveShadow;

  return { mesh, result };
}
