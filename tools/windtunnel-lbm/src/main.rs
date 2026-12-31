//! windtunnel-lbm — 3D D3Q19 LBM solver for Datum's wind-tunnel mode.
//!
//! Input: STL in scene (world) coordinates, optional explicit domain bounds.
//! Output: meta.json, field.json (u/v/w/solid at sample points), particles.json
//! (animated tracer frames), velocity.vtk.
//!
//! Important conventions:
//! - Domain is a uniform cubic lattice. `origin` is the corner of cell (0,0,0);
//!   cell (i,j,k) center is origin + (i+0.5, j+0.5, k+0.5) * dx.
//! - `bounds` (if given) describes the visible wind-tunnel box in the same
//!   world coordinates; the grid covers it (padded to whole cells).
//! - Flow goes +X. Inlet = fixed velocity, outlet = fixed pressure (rho = 1).

use rayon::prelude::*;
use serde::Serialize;
use std::collections::BTreeMap;
use std::env;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug)]
struct V3 {
    x: f32,
    y: f32,
    z: f32,
}
impl V3 {
    fn new(x: f32, y: f32, z: f32) -> Self {
        Self { x, y, z }
    }
    fn sub(self, o: Self) -> Self {
        Self::new(self.x - o.x, self.y - o.y, self.z - o.z)
    }
    fn dot(self, o: Self) -> f32 {
        self.x * o.x + self.y * o.y + self.z * o.z
    }
    fn cross(self, o: Self) -> Self {
        Self::new(
            self.y * o.z - self.z * o.y,
            self.z * o.x - self.x * o.z,
            self.x * o.y - self.y * o.x,
        )
    }
}

#[derive(Clone, Copy, Debug)]
struct Tri {
    a: V3,
    b: V3,
    c: V3,
}

fn parse_args() -> BTreeMap<String, String> {
    let mut m = BTreeMap::new();
    let mut it = env::args().skip(1);
    while let Some(k) = it.next() {
        if let Some(key) = k.strip_prefix("--") {
            if let Some(v) = it.next() {
                m.insert(key.to_string(), v);
            } else {
                m.insert(key.to_string(), "true".to_string());
            }
        } else if let Some((key, v)) = k.split_once('=') {
            m.insert(key.trim_start_matches('-').to_string(), v.to_string());
        }
    }
    m
}
fn getf(m: &BTreeMap<String, String>, k: &str, d: f32) -> f32 {
    m.get(k).and_then(|v| v.parse().ok()).unwrap_or(d)
}
fn geti(m: &BTreeMap<String, String>, k: &str, d: usize) -> usize {
    m.get(k).and_then(|v| v.parse().ok()).unwrap_or(d)
}
fn gets(m: &BTreeMap<String, String>, k: &str, d: &str) -> String {
    m.get(k).cloned().unwrap_or_else(|| d.to_string())
}

// ---------------------------------------------------------------- STL

fn read_stl(path: &str) -> Result<Vec<Tri>, String> {
    let mut buf = Vec::new();
    File::open(path)
        .map_err(|e| format!("open stl: {e}"))?
        .read_to_end(&mut buf)
        .map_err(|e| format!("read stl: {e}"))?;
    if buf.len() < 84 {
        return Err("stl too small".into());
    }
    let tri_count = u32::from_le_bytes([buf[80], buf[81], buf[82], buf[83]]) as usize;
    let expected = 84 + tri_count * 50;
    if expected == buf.len() {
        return parse_binary_stl(&buf, tri_count);
    }
    parse_ascii_stl(&buf)
}
fn f32le(b: &[u8], i: usize) -> f32 {
    f32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]])
}
fn parse_binary_stl(buf: &[u8], tri_count: usize) -> Result<Vec<Tri>, String> {
    let mut out = Vec::with_capacity(tri_count);
    let mut off = 84usize;
    for _ in 0..tri_count {
        if off + 50 > buf.len() {
            break;
        }
        off += 12; // normal
        let a = V3::new(f32le(buf, off), f32le(buf, off + 4), f32le(buf, off + 8));
        off += 12;
        let b = V3::new(f32le(buf, off), f32le(buf, off + 4), f32le(buf, off + 8));
        off += 12;
        let c = V3::new(f32le(buf, off), f32le(buf, off + 4), f32le(buf, off + 8));
        off += 14;
        out.push(Tri { a, b, c });
    }
    Ok(out)
}
fn parse_ascii_stl(buf: &[u8]) -> Result<Vec<Tri>, String> {
    let s = String::from_utf8_lossy(buf);
    let mut tris = Vec::new();
    let mut verts: Vec<V3> = Vec::new();
    for line in s.lines() {
        let t = line.trim();
        let low = t.to_ascii_lowercase();
        if low.starts_with("vertex") {
            let p: Vec<f32> = t.split_whitespace().filter_map(|x| x.parse().ok()).collect();
            if p.len() >= 2 {
                let n = p.len();
                verts.push(V3::new(p[n - 3], p[n - 2], p[n - 1]));
            }
            if verts.len() == 3 {
                tris.push(Tri { a: verts[0], b: verts[1], c: verts[2] });
                verts.clear();
            }
        }
    }
    if tris.is_empty() {
        return Err("no triangles parsed (ascii stl)".into());
    }
    Ok(tris)
}

#[derive(Clone, Copy, Debug)]
struct Bounds {
    min: V3,
    max: V3,
}
fn bounds_of(tris: &[Tri]) -> Bounds {
    let mut min = V3::new(f32::INFINITY, f32::INFINITY, f32::INFINITY);
    let mut max = V3::new(f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY);
    for t in tris {
        for p in [t.a, t.b, t.c] {
            min.x = min.x.min(p.x);
            min.y = min.y.min(p.y);
            min.z = min.z.min(p.z);
            max.x = max.x.max(p.x);
            max.y = max.y.max(p.y);
            max.z = max.z.max(p.z);
        }
    }
    Bounds { min, max }
}

fn ray_tri_intersect_x(orig: V3, dir: V3, tri: &Tri) -> Option<f32> {
    let eps = 1e-6;
    let e1 = tri.b.sub(tri.a);
    let e2 = tri.c.sub(tri.a);
    let pvec = dir.cross(e2);
    let det = e1.dot(pvec);
    if det.abs() < eps {
        return None;
    }
    let inv = 1.0 / det;
    let tvec = orig.sub(tri.a);
    let u = tvec.dot(pvec) * inv;
    if u < -eps || u > 1.0 + eps {
        return None;
    }
    let qvec = tvec.cross(e1);
    let v = dir.dot(qvec) * inv;
    if v < -eps || u + v > 1.0 + eps {
        return None;
    }
    let t = e2.dot(qvec) * inv;
    if t > eps {
        Some(t)
    } else {
        None
    }
}

/// Voxelize triangles into the grid (origin, dx, nx, ny, nz).
/// Parity ray-cast along +X through cell centers; handles concave/closed shapes.
fn voxelize(
    tris: &[Tri],
    origin: V3,
    dx: f32,
    nx: usize,
    ny: usize,
    nz: usize,
) -> Vec<u8> {
    // Even-odd ray parity through cell centres (single sample per cell): the
    // LBM collision is applied to the true voxel shape, so a rotated part is a
    // staircase of its real footprint rather than a bounding box. Combined with
    // the adaptive grid resolution from the backend and fluid-only streamline
    // sampling in the UI, the flow follows the actual model surface.
    let mut solid = vec![0u8; nx * ny * nz];
    let dir = V3::new(1.0, 0.0, 0.0);
    let tb: Vec<(f32, f32, f32, f32)> = tris
        .iter()
        .map(|t| {
            (
                t.a.y.min(t.b.y).min(t.c.y) - 1e-4,
                t.a.y.max(t.b.y).max(t.c.y) + 1e-4,
                t.a.z.min(t.b.z).min(t.c.z) - 1e-4,
                t.a.z.max(t.b.z).max(t.c.z) + 1e-4,
            )
        })
        .collect();
    for k in 0..nz {
        let z = origin.z + (k as f32 + 0.5) * dx;
        for j in 0..ny {
            let y = origin.y + (j as f32 + 0.5) * dx;
            let orig = V3::new(origin.x - 1.0, y, z);
            let mut hits: Vec<f32> = Vec::new();
            for (ti, tri) in tris.iter().enumerate() {
                let (y0, y1, z0, z1) = tb[ti];
                if y < y0 || y > y1 || z < z0 || z > z1 {
                    continue;
                }
                if let Some(t) = ray_tri_intersect_x(orig, dir, tri) {
                    hits.push(orig.x + t);
                }
            }
            if hits.is_empty() {
                continue;
            }
            hits.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let mut filtered: Vec<f32> = Vec::with_capacity(hits.len());
            for h in hits {
                if filtered.last().map(|p: &f32| (h - *p).abs() > dx * 0.02).unwrap_or(true) {
                    filtered.push(h);
                }
            }
            let base = (k * ny + j) * nx;
            let mut inside = false;
            let mut hi = 0usize;
            for i in 0..nx {
                let x = origin.x + (i as f32 + 0.5) * dx;
                while hi < filtered.len() && filtered[hi] < x {
                    inside = !inside;
                    hi += 1;
                }
                if inside {
                    solid[base + i] = 1;
                }
            }
        }
    }
    solid
}

// ---------------------------------------------------------------- LBM D3Q19

const CX: [i32; 19] = [0, 1, -1, 0, 0, 0, 0, 1, -1, 1, -1, 1, -1, 1, -1, 0, 0, 0, 0];
const CY: [i32; 19] = [0, 0, 0, 1, -1, 0, 0, 1, 1, -1, -1, 0, 0, 0, 0, 1, -1, 1, -1];
const CZ: [i32; 19] = [0, 0, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, 1, -1, -1, 1, 1, -1, -1];
const W: [f32; 19] = [
    1.0 / 3.0,
    1.0 / 18.0,
    1.0 / 18.0,
    1.0 / 18.0,
    1.0 / 18.0,
    1.0 / 18.0,
    1.0 / 18.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
    1.0 / 36.0,
];
const OPP: [usize; 19] = [0, 2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13, 16, 15, 18, 17];

#[inline(always)]
fn feq(q: usize, r: f32, u: f32, v: f32, w: f32) -> f32 {
    let cu = (CX[q] as f32) * u + (CY[q] as f32) * v + (CZ[q] as f32) * w;
    let u2 = u * u + v * v + w * w;
    W[q] * r * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * u2)
}

fn lbm3d(
    nx: usize,
    ny: usize,
    nz: usize,
    solid: &[u8],
    inlet_u: f32,
    steps: usize,
    omega: f32,
) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<f32>) {
    let ncell = nx * ny * nz;
    // Padded lattice with one solid ghost layer. Because the streaming step is
    // a pure pull (destination cell gathers from neighbours) the hot loops can
    // run in parallel over destination cells; bounce-back from walls/obstacle
    // is just the opposite population of the same cell.
    let px = nx + 2;
    let py = ny + 2;
    let pz = nz + 2;
    let np = px * py * pz;
    let mut sp = vec![1u8; np];
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let s = (k * ny + j) * nx + i;
                let ps = (k + 1) * py * px + (j + 1) * px + (i + 1);
                sp[ps] = solid[s];
            }
        }
    }
    let mut off = [0isize; 19];
    for q in 0..19 {
        off[q] = CX[q] as isize
            + CY[q] as isize * px as isize
            + CZ[q] as isize * (px * py) as isize;
    }
    let mut f = vec![0.0f32; np * 19];
    let mut fnext = vec![0.0f32; np * 19];
    let mut rho = vec![1.0f32; np];
    let mut ux = vec![0.0f32; np];
    let mut uy = vec![0.0f32; np];
    let mut uz = vec![0.0f32; np];

    for s in 0..np {
        if sp[s] == 1 {
            continue;
        }
        ux[s] = inlet_u;
        let base = s * 19;
        for q in 0..19 {
            f[base + q] = feq(q, 1.0, inlet_u, 0.0, 0.0);
        }
    }

    let clamp_v = |x: f32| -> f32 {
        if !x.is_finite() {
            0.0
        } else {
            x.clamp(-0.3, 0.3)
        }
    };

    for step in 0..steps {
        // 1. Macroscopic quantities.
        rho.par_iter_mut()
            .zip(ux.par_iter_mut())
            .zip(uy.par_iter_mut())
            .zip(uz.par_iter_mut())
            .enumerate()
            .for_each(|(s, (((r_slot, u_slot), v_slot), w_slot))| {
                if sp[s] == 1 {
                    return;
                }
                let base = s * 19;
                let mut r = 0.0f32;
                let mut m = 0.0f32;
                let mut n = 0.0f32;
                let mut p = 0.0f32;
                for q in 0..19 {
                    let fq = f[base + q];
                    r += fq;
                    m += fq * (CX[q] as f32);
                    n += fq * (CY[q] as f32);
                    p += fq * (CZ[q] as f32);
                }
                if !r.is_finite() || r < 1e-6 || r > 10.0 {
                    r = 1.0;
                    m = inlet_u;
                    n = 0.0;
                    p = 0.0;
                }
                *r_slot = r;
                *u_slot = clamp_v(m / r);
                *v_slot = clamp_v(n / r);
                *w_slot = clamp_v(p / r);
            });

        // 2. Inlet (padded i=1): fixed velocity, zero-gradient density.
        for k in 2..nz {
            for j in 2..ny {
                let s = (k * py + j) * px + 1;
                if sp[s] == 1 {
                    continue;
                }
                let r = if sp[s + 1] == 1 {
                    1.0
                } else {
                    rho[s + 1].clamp(0.85, 1.15)
                };
                rho[s] = r;
                ux[s] = inlet_u;
                uy[s] = 0.0;
                uz[s] = 0.0;
                let base = s * 19;
                for q in 0..19 {
                    f[base + q] = feq(q, r, inlet_u, 0.0, 0.0);
                }
            }
        }

        // 3. Collide (BGK) in place.
        f.par_chunks_mut(19).enumerate().for_each(|(s, fc)| {
            if sp[s] == 1 {
                return;
            }
            let r = rho[s];
            let u = ux[s];
            let v = uy[s];
            let w = uz[s];
            let base = s * 19;
            for q in 0..19 {
                let fi = fc[q];
                if !fi.is_finite() {
                    let eq = feq(q, r, u, v, w);
                    fc[q] = eq;
                } else {
                    fc[q] = fi - omega * (fi - feq(q, r, u, v, w));
                }
            }
            let _ = base;
        });

        // 4. Pull streaming + bounce-back from solid neighbours.
        fnext
            .par_chunks_mut(19)
            .enumerate()
            .for_each(|(s, dst)| {
                if sp[s] == 1 {
                    for q in 0..19 {
                        dst[q] = 0.0;
                    }
                    return;
                }
                let base = s * 19;
                for q in 0..19 {
                    let src = (s as isize - off[q]) as usize;
                    dst[q] = if sp[src] == 1 {
                        f[base + OPP[q]]
                    } else {
                        f[src * 19 + q]
                    };
                }
            });
        std::mem::swap(&mut f, &mut fnext);

        // 5. Outlet (padded i=nx): fixed pressure rho = 1, extrapolated velocity.
        for k in 1..=nz {
            for j in 1..=ny {
                let s = (k * py + j) * px + nx;
                if sp[s] == 1 {
                    continue;
                }
                let base = s * 19;
                let mut r = 0.0f32;
                let mut m = 0.0f32;
                let mut n = 0.0f32;
                let mut p = 0.0f32;
                for q in 0..19 {
                    let fq = f[base + q];
                    r += fq;
                    m += fq * (CX[q] as f32);
                    n += fq * (CY[q] as f32);
                    p += fq * (CZ[q] as f32);
                }
                let inv = if r.is_finite() && r > 1e-6 { 1.0 / r } else { 0.0 };
                let u = clamp_v(m * inv);
                let v = clamp_v(n * inv);
                let w = clamp_v(p * inv);
                rho[s] = 1.0;
                ux[s] = u;
                uy[s] = v;
                uz[s] = w;
                for q in 0..19 {
                    f[base + q] = feq(q, 1.0, u, v, w);
                }
            }
        }
        // Progress marker parsed by datum.tools.ops_cfd while streaming stdout.
        if step % 25 == 0 || step + 1 == steps {
            println!("CFD_PROGRESS {} {}", step + 1, steps);
            use std::io::Write;
            let _ = std::io::stdout().flush();
        }
    }

    // Final macroscopic quantities -> interior output arrays.
    let mut out_u = vec![0.0f32; ncell];
    let mut out_v = vec![0.0f32; ncell];
    let mut out_w = vec![0.0f32; ncell];
    let mut out_rho = vec![1.0f32; ncell];
    for k in 1..=nz {
        for j in 1..=ny {
            let row = (k * py + j) * px;
            let out_row = ((k - 1) * ny + (j - 1)) * nx;
            for i in 1..=nx {
                let s = row + i;
                if sp[s] == 1 {
                    continue;
                }
                let base = s * 19;
                let mut r = 0.0f32;
                let mut m = 0.0f32;
                let mut n = 0.0f32;
                let mut p = 0.0f32;
                for q in 0..19 {
                    let fq = f[base + q];
                    r += fq;
                    m += fq * (CX[q] as f32);
                    n += fq * (CY[q] as f32);
                    p += fq * (CZ[q] as f32);
                }
                if !r.is_finite() || r < 1e-6 {
                    r = 1.0;
                    m = 0.0;
                    n = 0.0;
                    p = 0.0;
                }
                let o = out_row + (i - 1);
                out_rho[o] = r;
                out_u[o] = clamp_v(m / r);
                out_v[o] = clamp_v(n / r);
                out_w[o] = clamp_v(p / r);
            }
        }
    }
    (out_u, out_v, out_w, out_rho)
}

// ---------------------------------------------------------------- tracer particles

struct Rng(u32);
impl Rng {
    fn next(&mut self) -> f32 {
        self.0 = self.0.wrapping_mul(1103515245).wrapping_add(12345);
        ((self.0 >> 16) & 0x7fff) as f32 / 32767.0
    }
}

#[inline]
fn is_solid(solid: &[u8], nx: usize, ny: usize, nz: usize, i: isize, j: isize, k: isize) -> bool {
    if i < 0 || j < 0 || k < 0 || i >= nx as isize || j >= ny as isize || k >= nz as isize {
        return true;
    }
    solid[((k as usize) * ny + j as usize) * nx + i as usize] == 1
}

#[inline]
fn sample_vel(
    ux: &[f32],
    uy: &[f32],
    uz: &[f32],
    nx: usize,
    ny: usize,
    nz: usize,
    i: isize,
    j: isize,
    k: isize,
) -> (f32, f32, f32) {
    let ii = i.clamp(0, nx as isize - 1) as usize;
    let jj = j.clamp(0, ny as isize - 1) as usize;
    let kk = k.clamp(0, nz as isize - 1) as usize;
    let s = (kk * ny + jj) * nx + ii;
    (ux[s], uy[s], uz[s])
}

#[derive(Serialize)]
struct ParticleFrame {
    t: f32,
    points: Vec<[f32; 3]>,
}

fn spawn_inlet(
    rng: &mut Rng,
    solid: &[u8],
    nx: usize,
    ny: usize,
    nz: usize,
    origin: V3,
    dx: f32,
) -> [f32; 3] {
    for _ in 0..80 {
        let i: isize = 1;
        let j = 1 + (rng.next() * ((ny as f32) - 2.5).max(1.0)) as isize;
        let k = 1 + (rng.next() * ((nz as f32) - 2.5).max(1.0)) as isize;
        if !is_solid(solid, nx, ny, nz, i, j, k)
            && !is_solid(solid, nx, ny, nz, i + 1, j, k)
        {
            return [
                origin.x + (i as f32 + 0.5) * dx,
                origin.y + (j as f32 + 0.5) * dx,
                origin.z + (k as f32 + 0.5) * dx,
            ];
        }
    }
    [
        origin.x + 1.5 * dx,
        origin.y + (ny as f32 * 0.5) * dx,
        origin.z + (nz as f32 * 0.5) * dx,
    ]
}

fn trace_particles(
    ux: &[f32],
    uy: &[f32],
    uz: &[f32],
    solid: &[u8],
    nx: usize,
    ny: usize,
    nz: usize,
    origin: V3,
    dx: f32,
    frames: usize,
    count: usize,
    inlet_u: f32,
) -> Vec<ParticleFrame> {
    let mut rng = Rng(0x1234_5678);
    let mut pts: Vec<[f32; 3]> = Vec::with_capacity(count);
    // Seed particles throughout the fluid domain so the whole tunnel shows flow
    // from frame 0; when a particle leaves the domain it re-enters at the inlet.
    let mut guard = 0usize;
    while pts.len() < count && guard < count * 60 {
        guard += 1;
        let i = 1 + (rng.next() * ((nx as f32) - 2.5).max(1.0)) as isize;
        let j = 1 + (rng.next() * ((ny as f32) - 2.5).max(1.0)) as isize;
        let k = 1 + (rng.next() * ((nz as f32) - 2.5).max(1.0)) as isize;
        if is_solid(solid, nx, ny, nz, i, j, k) {
            continue;
        }
        pts.push([
            origin.x + (i as f32 + 0.5) * dx,
            origin.y + (j as f32 + 0.5) * dx,
            origin.z + (k as f32 + 0.5) * dx,
        ]);
    }
    while pts.len() < count {
        pts.push(spawn_inlet(&mut rng, solid, nx, ny, nz, origin, dx));
    }

    // A particle moving at inlet speed crosses ~90% of the tunnel during the
    // animation; local speed ratio modulates it (faster around the obstacle,
    // slower in the wake). This is visualization scaling, not physical time.
    let cells_per_frame = (nx as f32) * 0.9 / (frames.max(1) as f32);
    let substeps = 4usize;
    let inv_inlet = 1.0 / inlet_u.max(1e-4);
    let mut out = Vec::with_capacity(frames);

    for fidx in 0..frames {
        out.push(ParticleFrame {
            t: fidx as f32 * 0.05,
            points: pts.clone(),
        });
        for p in pts.iter_mut() {
            for _sub in 0..substeps {
                let gi = ((p[0] - origin.x) / dx).floor() as isize;
                let gj = ((p[1] - origin.y) / dx).floor() as isize;
                let gk = ((p[2] - origin.z) / dx).floor() as isize;
                if is_solid(solid, nx, ny, nz, gi, gj, gk) {
                    *p = spawn_inlet(&mut rng, solid, nx, ny, nz, origin, dx);
                    break;
                }
                let (vx, vy, vz) = sample_vel(ux, uy, uz, nx, ny, nz, gi, gj, gk);
                let mag = (vx * vx + vy * vy + vz * vz).sqrt();
                if !mag.is_finite() || mag < inlet_u * 0.03 {
                    *p = spawn_inlet(&mut rng, solid, nx, ny, nz, origin, dx);
                    break;
                }
                let rel = (mag * inv_inlet).min(3.0);
                let step_cells = cells_per_frame * rel / (substeps as f32);
                let step_mm = step_cells * dx;
                let nx_ = p[0] + vx / mag * step_mm;
                let ny_ = p[1] + vy / mag * step_mm;
                let nz_ = p[2] + vz / mag * step_mm;
                let ti = ((nx_ - origin.x) / dx).floor() as isize;
                let tj = ((ny_ - origin.y) / dx).floor() as isize;
                let tk = ((nz_ - origin.z) / dx).floor() as isize;
                if is_solid(solid, nx, ny, nz, ti, tj, tk) {
                    *p = spawn_inlet(&mut rng, solid, nx, ny, nz, origin, dx);
                    break;
                }
                // Out through the outlet (or any other boundary): re-enter at inlet.
                if ti >= nx as isize - 2
                    || tj < 1
                    || tk < 1
                    || tj >= ny as isize - 1
                    || tk >= nz as isize - 1
                    || ti < 1
                {
                    *p = spawn_inlet(&mut rng, solid, nx, ny, nz, origin, dx);
                    break;
                }
                p[0] = nx_;
                p[1] = ny_;
                p[2] = nz_;
            }
        }
    }
    out
}

// ---------------------------------------------------------------- outputs

fn write_vtk(
    path: &PathBuf,
    nx: usize,
    ny: usize,
    nz: usize,
    origin: V3,
    dx: f32,
    ux: &[f32],
    uy: &[f32],
    uz: &[f32],
    solid: &[u8],
) -> Result<(), String> {
    let mut f = File::create(path).map_err(|e| format!("vtk create: {e}"))?;
    writeln!(f, "# vtk DataFile Version 3.0").ok();
    writeln!(f, "windtunnel-lbm").ok();
    writeln!(f, "ASCII").ok();
    writeln!(f, "DATASET STRUCTURED_POINTS").ok();
    writeln!(f, "DIMENSIONS {} {} {}", nx, ny, nz).ok();
    writeln!(f, "ORIGIN {} {} {}", origin.x, origin.y, origin.z).ok();
    writeln!(f, "SPACING {} {} {}", dx, dx, dx).ok();
    writeln!(f, "POINT_DATA {}", nx * ny * nz).ok();
    writeln!(f, "VECTORS velocity float").ok();
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let s = (k * ny + j) * nx + i;
                writeln!(f, "{} {} {}", ux[s], uy[s], uz[s]).ok();
            }
        }
    }
    writeln!(f, "SCALARS solid unsigned_char 1").ok();
    writeln!(f, "LOOKUP_TABLE default").ok();
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let s = (k * ny + j) * nx + i;
                writeln!(f, "{}", solid[s]).ok();
            }
        }
    }
    Ok(())
}

fn main() {
    let args = parse_args();
    if args.get("help").is_some() {
        println!("windtunnel-lbm --stl model.stl --out outdir [--bounds minx,miny,minz,maxx,maxy,maxz --res 120 --inlet 0.06 --steps 720 --frames 48 --particles 900 --tau 0.8]");
        return;
    }
    let stl = gets(&args, "stl", "");
    if stl.is_empty() {
        eprintln!("--stl required");
        std::process::exit(2);
    }
    let out_dir = PathBuf::from(gets(&args, "out", "out"));
    fs::create_dir_all(&out_dir).ok();

    let inlet = getf(&args, "inlet", 0.06).clamp(0.01, 0.08);
    let steps = geti(&args, "steps", 720).max(50);
    let frames = geti(&args, "frames", 48).max(10);
    let particles = geti(&args, "particles", 900).max(50);
    let tau = getf(&args, "tau", 0.8).clamp(0.6, 2.0);
    let res = geti(&args, "res", 120).clamp(20, 240);
    let pad_mm = getf(&args, "pad", 20.0);

    let tris = read_stl(&stl).unwrap_or_else(|e| {
        eprintln!("{e}");
        std::process::exit(2);
    });
    if tris.is_empty() {
        eprintln!("empty STL");
        std::process::exit(2);
    }
    let mb = bounds_of(&tris);

    // Domain: explicit bounds (e.g. wind-tunnel box) or model bbox + pad.
    let (bx0, by0, bz0, bx1, by1, bz1) = if let Some(b) = args.get("bounds") {
        let vals: Vec<f32> = b.split(',').filter_map(|x| x.trim().parse().ok()).collect();
        if vals.len() == 6 && vals[3] > vals[0] && vals[4] > vals[1] && vals[5] > vals[2] {
            (vals[0], vals[1], vals[2], vals[3], vals[4], vals[5])
        } else {
            eprintln!("bad --bounds, expected minx,miny,minz,maxx,maxy,maxz");
            std::process::exit(2);
        }
    } else {
        (
            mb.min.x - pad_mm,
            mb.min.y - pad_mm,
            mb.min.z - pad_mm,
            mb.max.x + pad_mm,
            mb.max.y + pad_mm,
            mb.max.z + pad_mm,
        )
    };
    let ex = bx1 - bx0;
    let ey = by1 - by0;
    let ez = bz1 - bz0;
    let max_ext = ex.max(ey).max(ez);
    let dx = max_ext / (res as f32);
    let nx = ((ex / dx).ceil() as usize).max(8);
    let ny = ((ey / dx).ceil() as usize).max(8);
    let nz = ((ez / dx).ceil() as usize).max(8);
    let origin = V3::new(bx0, by0, bz0);

    // Model vs domain check (log to stderr; backend also checks).
    let intersects = mb.max.x >= bx0 && mb.min.x <= bx1 && mb.max.y >= by0 && mb.min.y <= by1
        && mb.max.z >= bz0 && mb.min.z <= bz1;
    if !intersects {
        eprintln!(
            "model bbox [{:.1},{:.1},{:.1}]..[{:.1},{:.1},{:.1}] is outside domain [{:.1},{:.1},{:.1}]..[{:.1},{:.1},{:.1}]",
            mb.min.x, mb.min.y, mb.min.z, mb.max.x, mb.max.y, mb.max.z, bx0, by0, bz0, bx1, by1, bz1
        );
    }

    let solid = voxelize(&tris, origin, dx, nx, ny, nz);
    let solid_cells = solid.iter().filter(|v| **v == 1).count();
    let omega = 1.0 / tau;
    let (mut ux, mut uy, mut uz, rho) = lbm3d(nx, ny, nz, &solid, inlet, steps, omega);
    for v in ux.iter_mut() {
        if !v.is_finite() {
            *v = 0.0;
        }
    }
    for v in uy.iter_mut() {
        if !v.is_finite() {
            *v = 0.0;
        }
    }
    for v in uz.iter_mut() {
        if !v.is_finite() {
            *v = 0.0;
        }
    }

    // Diagnostics: speed stats and pressure (p = (rho-1)/3 in lattice units).
    let mut max_speed = 0.0f64;
    let mut sum_speed = 0.0f64;
    let mut fluid_n = 0usize;
    let mut p_up_sum = 0.0f64;
    let mut p_up_n = 0usize;
    let mut p_dn_sum = 0.0f64;
    let mut p_dn_n = 0usize;
    let mut p_front_sum = 0.0f64;
    let mut p_front_n = 0usize;
    let mut imin = nx as isize;
    let mut imax = -1isize;
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let s = (k * ny + j) * nx + i;
                if solid[s] == 1 {
                    let ii = i as isize;
                    if ii < imin {
                        imin = ii;
                    }
                    if ii > imax {
                        imax = ii;
                    }
                    continue;
                }
                let sp = ((ux[s] * ux[s] + uy[s] * uy[s] + uz[s] * uz[s]) as f64).sqrt();
                if sp > max_speed {
                    max_speed = sp;
                }
                sum_speed += sp;
                fluid_n += 1;
            }
        }
    }
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let s = (k * ny + j) * nx + i;
                if solid[s] == 1 {
                    continue;
                }
                let p = ((rho[s] - 1.0) / 3.0) as f64;
                let ii = i as isize;
                if imax >= 0 {
                    if ii < imin - 3 {
                        p_up_sum += p;
                        p_up_n += 1;
                    } else if ii > imax + 3 {
                        p_dn_sum += p;
                        p_dn_n += 1;
                    } else if ii >= imin - 3 && ii <= imin + 1 {
                        p_front_sum += p;
                        p_front_n += 1;
                    }
                }
            }
        }
    }
    let mean = |s: f64, n: usize| if n > 0 { s / n as f64 } else { 0.0 };
    let p_up = mean(p_up_sum, p_up_n);
    let p_dn = mean(p_dn_sum, p_dn_n);
    let p_front = mean(p_front_sum, p_front_n);
    let mean_speed = mean(sum_speed, fluid_n);

    let meta = serde_json::json!({
        "solver": "lbm3d-d3q19",
        "nx": nx, "ny": ny, "nz": nz,
        "dx": dx,
        "origin": [origin.x, origin.y, origin.z],
        "bounds": [bx0, by0, bz0, bx1, by1, bz1],
        "inlet_lattice": inlet,
        "steps": steps,
        "tau": tau,
        "cells": nx * ny * nz,
        "solid_cells": solid_cells,
        "model_bbox": [mb.min.x, mb.min.y, mb.min.z, mb.max.x, mb.max.y, mb.max.z],
        "speed_max": max_speed,
        "speed_mean": mean_speed,
        "pressure_proxy": {
            "upstream": p_up,
            "front_face": p_front,
            "downstream": p_dn,
            "delta_front_minus_downstream": p_front - p_dn,
            "delta_upstream_minus_downstream": p_up - p_dn
        }
    });

    let traces = trace_particles(
        &ux, &uy, &uz, &solid, nx, ny, nz, origin, dx, frames, particles, inlet,
    );

    // Field at full resolution for UI streamlines. origin = corner of cell (0,0,0).
    let mut du = Vec::with_capacity(nx * ny * nz);
    let mut dv = Vec::with_capacity(nx * ny * nz);
    let mut dw = Vec::with_capacity(nx * ny * nz);
    let mut ds = Vec::with_capacity(nx * ny * nz);
    let q4 = |v: f32| -> f32 { (v * 10000.0).round() / 10000.0 };
    for s in 0..nx * ny * nz {
        du.push(q4(ux[s]));
        dv.push(q4(uy[s]));
        dw.push(q4(uz[s]));
        ds.push(solid[s]);
    }

    #[derive(Serialize)]
    struct Field {
        nx: usize,
        ny: usize,
        nz: usize,
        dx: f32,
        origin: [f32; 3],
        u: Vec<f32>,
        v: Vec<f32>,
        w: Vec<f32>,
        solid: Vec<u8>,
    }
    let field = Field {
        nx,
        ny,
        nz,
        dx,
        origin: [origin.x, origin.y, origin.z],
        u: du,
        v: dv,
        w: dw,
        solid: ds,
    };

    fs::write(out_dir.join("meta.json"), serde_json::to_string_pretty(&meta).unwrap()).ok();
    fs::write(out_dir.join("particles.json"), serde_json::to_string(&traces).unwrap()).ok();
    fs::write(out_dir.join("field.json"), serde_json::to_string(&field).unwrap()).ok();
    let _ = write_vtk(
        &out_dir.join("velocity.vtk"),
        nx,
        ny,
        nz,
        origin,
        dx,
        &ux,
        &uy,
        &uz,
        &solid,
    );
    println!("{}", serde_json::to_string(&meta).unwrap());
}
