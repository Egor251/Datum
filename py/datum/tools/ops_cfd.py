"""Простая CFD/flow-песочница для режима аэротрубы.

Сейчас это не настоящий CFD по геометрии модели, а воспроизводимый playback
(аналитическое вихревое поле) + хранение конфигурации туннеля в проекте.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Any

from datum.tools.ops_base import Project, _guard, open_project
from datum.tools.registry import Arg, op


@op("cfd_tunnel", cli_name="cfd-tunnel", group="cfd", isolate=False,
    title="Показать картинку потока (legacy)",
    summary="Загрузить PNG из output/ как flow-изображение (legacy).")
async def cfd_tunnel(
    project: Project,
    image: Annotated[str | None, Arg(help="PNG в проекте; по умолчанию output/flow_tunnel.png")] = None,
) -> dict[str, Any]:
    def run():
        pr = open_project(project)
        root = Path(pr.root)
        rel = image or "output/flow_tunnel.png"
        source = root / rel
        if not source.is_file():
            return {"error": f"Нет файла {rel}"}
        blob = source.read_bytes()
        digest = pr.cache.put_blob(blob, "png", kind="cfd", meta={"source": rel, "bytes": len(blob)})
        path = pr.cache.blob_path(digest, "png")
        shown = (str(path.relative_to(root)) if path is not None and path.is_relative_to(root) else str(path))

        verdict = {}
        vfile = root / "output" / "cfd_verdict.json"
        if vfile.is_file():
            try:
                verdict = json.loads(vfile.read_text(encoding="utf-8"))
            except Exception:
                verdict = {}

        report = f"Картинка: {shown}"
        if verdict:
            report += (
                f"\nВердикт: {verdict.get('verdict')}; "
                f"тяга {verdict.get('numbers', {}).get('thrust_N')} N; "
                f"допущений {len(verdict.get('assumes', []))}")
        return {
            "image": {"url": f"/obj/{digest}.png", "path": shown},
            "verdict": verdict.get("verdict"),
            "numbers": verdict.get("numbers", {}),
            "report": report,
        }

    return _guard(run)


def _vortex_uv(x: float, z: float, gamma: float, alpha: float, nu: float):
    import math
    r2 = x * x + z * z
    r = math.sqrt(r2)
    core = 4.0 * nu / max(alpha, 1e-12)
    swirl = 0.0 if r < 1e-12 else gamma / (2 * math.pi * r) * (1.0 - math.exp(-r2 / core))
    ur = -alpha * r
    ux = ur * (x / r) - swirl * (z / r) if r > 1e-12 else 0.0
    uz = ur * (z / r) + swirl * (x / r) if r > 1e-12 else 0.0
    return ux, uz


def _frame_png(particles, gamma, alpha, nu, index, tunnel):
    import io
    import math
    from PIL import Image, ImageDraw

    w, h = 900, 560
    img = Image.new("RGB", (w, h), (14, 18, 26))
    d = ImageDraw.Draw(img)

    # tunnel frame
    left, right, bottom, top = 30, w - 30, h - 50, 30
    d.rectangle([left, top, right, bottom], outline=(70, 85, 105), width=2)
    d.text((32, 12), f"Wind tunnel preview (synthetic flow) — frame {index:03d}", fill=(200, 212, 228))
    ttxt = f"tunnel LxWxH={tunnel['length']}x{tunnel['width']}x{tunnel['height']}mm inlet={tunnel['inlet_mps']}m/s"
    d.text((32, h - 28), ttxt, fill=(140, 160, 180))

    # model placeholder box in center
    mx0, my0 = int(w * 0.45), int(h * 0.45)
    mx1, my1 = int(w * 0.58), int(h * 0.62)
    d.rectangle([mx0, my0, mx1, my1], outline=(120, 140, 160), width=2)
    d.text((mx0 + 6, my0 + 6), "model", fill=(150, 165, 185))

    def px(x, z):
        return (int(left + (x + 0.5) / 1.0 * (right - left)),
                int(bottom - (z + 0.3) / 0.6 * (bottom - top)))

    for x, z in particles:
        ux, uz = _vortex_uv(x, z, gamma, alpha, nu)
        speed = min(math.hypot(ux, uz) / 1.2, 1.0)
        colour = (int(70 + 180 * speed), int(180 + 60 * (1 - speed)), int(235 - 170 * speed))
        sx, sy = px(x, z)
        d.ellipse([sx - 2, sy - 2, sx + 2, sy + 2], fill=colour)

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


@op("cfd_sim", cli_name="cfd-sim", group="cfd", isolate=False,
    title="Сгенерировать playback потока (аэротруба, preview)",
    summary=("Генерирует синтетический CFD-like playback для режима аэротрубы. "
             "Пока это preview (не CFD по реальной геометрии модели)."))
async def cfd_sim(
    project: Project,
    frames: Annotated[int, Arg(help="Количество кадров")] = 48,
    gamma: Annotated[float, Arg(help="Циркуляция")] = 2.0,
    alpha: Annotated[float, Arg(help="Сжатие/втяжка")] = 0.5,
    nu: Annotated[float, Arg(help="Вязкость")] = 0.02,
    tunnel_length_mm: Annotated[float, Arg(help="Длина туннеля, мм")] = 600.0,
    tunnel_width_mm: Annotated[float, Arg(help="Ширина туннеля, мм")] = 200.0,
    tunnel_height_mm: Annotated[float, Arg(help="Высота туннеля, мм")] = 200.0,
    inlet_mps: Annotated[float, Arg(help="Скорость на входе, м/с")] = 10.0,
) -> dict[str, Any]:
    def run():
        pr = open_project(project)
        n = max(4, min(int(frames), 120))
        dt, seeds = 0.02, 320
        tunnel = {
            "length": float(tunnel_length_mm),
            "width": float(tunnel_width_mm),
            "height": float(tunnel_height_mm),
            "inlet_mps": float(inlet_mps),
        }
        # save config for UI/next steps
        cfg_path = Path(pr.root) / "cfd" / "tunnel.json"
        cfg_path.parent.mkdir(parents=True, exist_ok=True)
        cfg_path.write_text(json.dumps({"tunnel": tunnel, "flow": {"gamma": gamma, "alpha": alpha, "nu": nu, "frames": n}}, ensure_ascii=False, indent=2), encoding="utf-8")

        particles = [(-0.5 + (i % 20) / 19.0, -0.3 + (i // 20) / 15.0 * 0.6) for i in range(seeds)]
        record = []
        for k in range(n):
            png = _frame_png(particles, gamma, alpha, nu, k, tunnel)
            digest = pr.cache.put_blob(png, "png", kind="cfd-frame", meta={"frame": k, "solver": "preview-vortex"})
            record.append({"t": round(k * dt, 4), "url": f"/obj/{digest}.png"})
            advanced = []
            for x, z in particles:
                ux, uz = _vortex_uv(x, z, gamma, alpha, nu)
                nx, nz = x + dt * ux, z + dt * uz
                if not (-0.5 <= nx <= 0.5 and -0.3 <= nz <= 0.3):
                    nx, nz = -0.5, (z + 0.3) % 0.6 - 0.3
                advanced.append((nx, nz))
            particles = advanced

        verdict = {}
        vfile = Path(pr.root) / "output" / "cfd_verdict.json"
        if vfile.is_file():
            try:
                verdict = json.loads(vfile.read_text(encoding="utf-8"))
            except Exception:
                verdict = {}

        playback = {
            "kind": "cfd",
            "frames": record,
            "dt": dt,
            "verdict": verdict.get("verdict"),
            "numbers": verdict.get("numbers", {}),
            "assumes": ["Synthetic preview flow (not CFD over project geometry).", "Tunnel config is stored but not yet used by a real solver."],
            "tunnel": tunnel,
        }
        pdata = json.dumps(playback, ensure_ascii=False).encode("utf-8")
        pd = pr.cache.put_blob(pdata, "json", kind="cfd-playback", meta={"frames": n, "kind": "cfd"})
        return {
            "ok": True,
            "frames": n,
            "seconds": round(n * dt, 3),
            "tunnel": tunnel,
            "config": str(cfg_path.relative_to(pr.root)),
            "playback": {"url": f"/obj/{pd}.json"},
            "events": [{"t": "cfd.result", "url": f"/obj/{pd}.json", "frames": n}],
            "report": f"Сгенерирован preview-поток: {n} кадров ({n * dt:.2f} с); конфиг: cfd/tunnel.json; playback: /obj/{pd}.json",
        }

    return _guard(run)
