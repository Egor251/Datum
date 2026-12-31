"""Операции менеджера плагинов Datum: список, включение, установка, удаление."""

from __future__ import annotations

from typing import Annotated, Any

from datum.plugins import manager as PM
from datum.tools.registry import Arg, op


@op("plugin_list", cli_name="plugin-list", group="плагины",
    title="Список плагинов",
    summary="Обнаруженные плагины (встроенные и пользовательские), состояние и ошибки загрузки.")
async def plugin_list() -> dict[str, Any]:
    try:
        plugins = PM.list_plugins()
        return {
            "ok": True,
            "plugins": plugins,
            "dirs": {"bundled": str(PM.bundled_dir()), "user": str(PM.user_dir()),
                      "state": str(PM.state_file())},
            "report": f"Плагинов: {len(plugins)}; включено: {sum(p['enabled'] for p in plugins)}.",
        }
    except Exception as e:  # noqa: BLE001 - граница операции
        return {"ok": False, "error": f"{type(e).__name__}: {e}", "plugins": []}


@op("plugin_set_enabled", cli_name="plugin-enable", group="плагины",
    title="Включить/выключить плагин",
    summary="Сохраняет состояние плагина; включение подгружает entry сразу, выключение применяется после перезапуска.")
async def plugin_set_enabled(
    plugin: Annotated[str, Arg(help="id плагина")],
    enabled: Annotated[bool, Arg(help="true — включить, false — выключить")],
) -> dict[str, Any]:
    try:
        res = PM.set_enabled(plugin, bool(enabled))
        return {"ok": True, **res, "report": f"Плагин {plugin}: {'включён' if enabled else 'выключен'}."}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}


@op("plugin_install", cli_name="plugin-install", group="плагины",
    title="Установить плагин",
    summary="Копирует плагин из локального каталога или .zip в пользовательский каталог и включает его.")
async def plugin_install(
    source: Annotated[str, Arg(help="Путь к каталогу плагина или .zip")],
) -> dict[str, Any]:
    try:
        rec = PM.install_plugin(source)
        return {"ok": True, "plugin": rec, "report": f"Плагин {rec['name']} ({rec['id']}) установлен."}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}


@op("plugin_uninstall", cli_name="plugin-uninstall", group="плагины",
    title="Удалить пользовательский плагин",
    summary="Удаляет каталог пользовательского плагина; встроенные плагины удалять нельзя.")
async def plugin_uninstall(
    plugin: Annotated[str, Arg(help="id плагина")],
) -> dict[str, Any]:
    try:
        res = PM.uninstall_plugin(plugin)
        return {"ok": True, **res, "report": f"Плагин {plugin} удалён."}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}
