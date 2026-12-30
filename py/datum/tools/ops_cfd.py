"""Показ внешнего CFD-артефакта в окне Datum.

Картинка приходит из openfoam-mcp + cfd_bridge и лежит в проекте как обычный
файл. Операция публикует её через cache.blob — тем же каналом, что `section`
и `scene_view`, поэтому окно показывает её без нового типа данных.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Any

from datum.tools.ops_base import Project, _guard, open_project
from datum.tools.registry import Arg, op


@op("cfd_tunnel", cli_name="cfd-tunnel", group="cfd", isolate=False,
    title="Аэродинамическая труба по внешнему CFD",
    summary=("Показать в окне PNG поля течения и вердикт из output/: тяга, "
             "заключение и допущения солвера."))
async def cfd_tunnel(
    project: Project,
    image: Annotated[str | None, Arg(help="PNG в проекте; по умолчанию output/flow_tunnel.png")] = None,
) -> dict[str, Any]:
    """Опубликовать готовую картинку через общий механизм `/obj/…`."""
    def run():
        pr = open_project(project)
        root = Path(pr.root)
        rel = image or "output/flow_tunnel.png"
        source = root / rel
        if not source.is_file():
            return {"error": f"нет файла {rel}"}
        blob = source.read_bytes()
        digest = pr.cache.put_blob(
            blob, "png", kind="cfd",
            meta={"source": rel, "bytes": len(blob)},
        )
        path = pr.cache.blob_path(digest, "png")
        shown = (str(path.relative_to(root))
                 if path is not None and path.is_relative_to(root) else str(path))

        verdict = {}
        vfile = root / "output" / "cfd_verdict.json"
        if vfile.is_file():
            verdict = json.loads(vfile.read_text(encoding="utf-8"))

        report = f"картинка: {shown}"
        if verdict:
            report += (f"\nвердикт: {verdict.get('verdict')}; "
                       f"тяга {verdict.get('numbers', {}).get('thrust_N')} Н; "
                       f"допущений {len(verdict.get('assumes', []))}")
        return {
            "image": {"url": f"/obj/{digest}.png", "path": shown},
            "verdict": verdict.get("verdict"),
            "numbers": verdict.get("numbers", {}),
            "report": report,
        }

    return _guard(run)


def _vortex_uv(x: float, z: float, gamma: float, alpha: float, nu: float):
    """Analytic Navier-Stokes vortex (Burgers) in the (x,z) slice."""
    import math

    r2 = x * x + z * z
    r = math.sqrt(r2)
    core = 4.0 * nu / max(alpha, 1e-12)
    swirl = 0.0 if r < 1e-12 else gamma / (2 * math.pi * r) * (
        1.0 - math.exp(-r2 / core))
    ur = -alpha * r
    ux = ur * (x / r) - swirl * (z / r) if r > 1e-12 else 0.0
    uz = ur * (z / r) + swirl * (x / r) if r > 1e-12 else 0.0
    return ux, uz


def _frame_png(particles, gamma, alpha, nu, index):
    import math

    from PIL import Image, ImageDraw

    w, h = 900, 560
    img = Image.new("RGB", (w, h), (14, 18, 26))
    d = ImageDraw.Draw(img)
    d.rectangle([30, 30, w - 30, h - 50], outline=(70, 85, 105), width=2)

    def px(x, z):
        return (int(30 + (x + 0.5) / 1.0 * (w - 60)),
                int(h - 50 - (z + 0.3) / 0.6 * (h - 80)))

    for x, z in particles:
        ux, uz = _vortex_uv(x, z, gamma, alpha, nu)
        speed = min(math.hypot(ux, uz) / 1.2, 1.0)
        colour = (int(70 + 180 * speed), int(180 + 60 * (1 - speed)), int(235 - 170 * speed))
        sx, sy = px(x, z)
        d.ellipse([sx - 2, sy - 2, sx + 2, sy + 2], fill=colour)

    d.text((32, 12), f"NS vortex — frame {index:03d} (Burgers, exact solution)",
           fill=(200, 212, 228))
    import io
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


@op("cfd_sim", cli_name="cfd-sim", group="cfd", isolate=False,
    title="Симуляция поля течения",
    summary=("Записать покадровую симуляцию вихря Навье–Стокса и выдать playback "
             "для проигрывателя окна."))
async def cfd_sim(
    project: Project,
    frames: Annotated[int, Arg(help="число кадров")] = 48,
    gamma: Annotated[float, Arg(help="циркуляция")] = 2.0,
    alpha: Annotated[float, Arg(help="скорость растяжения")] = 0.5,
    nu: Annotated[float, Arg(help="вязкость")] = 0.02,
) -> dict[str, Any]:
    """Публикует кадры и playback-запись через общий канал `/obj/…`."""
    import math

    def run():
        pr = open_project(project)
        n = max(4, min(int(frames), 120))
        dt, seeds = 0.02, 320
        particles = [
            (-0.5 + (i % 20) / 19.0, -0.3 + (i // 20) / 15.0 * 0.6)
            for i in range(seeds)
        ]
        record = []
        for k in range(n):
            png = _frame_png(particles, gamma, alpha, nu, k)
            digest = pr.cache.put_blob(png, "png", kind="cfd-frame",
                                       meta={"frame": k, "solver": "burgers"})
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
            verdict = json.loads(vfile.read_text(encoding="utf-8"))
        playback = {
            "kind": "cfd", "frames": record, "dt": dt,
            "verdict": verdict.get("verdict"),
            "numbers": verdict.get("numbers", {}),
            "assumes": verdict.get("assumes", []),
        }
        pdata = json.dumps(playback, ensure_ascii=False).encode("utf-8")
        pd = pr.cache.put_blob(pdata, "json", kind="cfd-playback",
                               meta={"frames": n, "kind": "cfd"})
        return {
            "ok": True, "frames": n, "seconds": round(n * dt, 3),
            "playback": {"url": f"/obj/{pd}.json"},
            "events": [{"t": "cfd.result", "url": f"/obj/{pd}.json", "frames": n}],
            "report": f"записано {n} кадров ({n * dt:.2f} с); "
                      f"playback: /obj/{pd}.json",
        }

    return _guard(run)
