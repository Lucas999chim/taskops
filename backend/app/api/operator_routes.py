"""Operator catalog and admin plugin management."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request

from app.api.deps import current_actor
from app.services.access import is_global_admin
from app.services.operators.python_script import list_scripts
from app.services.operators.registry import (
    PluginNotFound,
    PluginSourceError,
    registry,
)

router = APIRouter()


@router.get("/operators/catalog")
def operator_catalog(request: Request) -> dict:
    """Built-in and loaded custom operators, with their parameter schema."""
    current_actor(request)
    return registry.catalog()


@router.get("/operators/scripts")
def operator_scripts(request: Request) -> dict:
    """Read-only listing of regular .py files under PYTHON_SCRIPTS_DIR."""
    current_actor(request)
    return list_scripts()


@router.get("/admin/plugins")
def list_plugins(request: Request) -> dict:
    """Directory, last scan time, loaded plugins, and load failures."""
    _require_global_admin(request)
    return registry.admin_status()


@router.post("/admin/plugins/reload")
def reload_plugins(request: Request) -> dict:
    """Force an immediate rescan and return the same shape as the list."""
    _require_global_admin(request)
    registry.scan(force=True)
    return registry.admin_status()


@router.get("/admin/plugins/{plugin_id}/source")
def plugin_source(plugin_id: str, request: Request) -> dict:
    """Read one loaded plugin file as UTF-8 text. Never writes."""
    _require_global_admin(request)
    try:
        return registry.plugin_source(plugin_id)
    except PluginNotFound:
        raise HTTPException(status_code=404, detail="plugin not found") from None
    except PluginSourceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


def _require_global_admin(request: Request) -> None:
    if not is_global_admin(current_actor(request)):
        raise HTTPException(status_code=403, detail="forbidden")
